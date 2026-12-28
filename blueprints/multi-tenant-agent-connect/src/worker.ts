// The Worker. One deployment answers text messages for every firm in its
// configuration, and nothing else.
//
//   POST /webhook   Twilio Conversation Orchestrator events. A text message gets a reply.
//
// The order of the checks is the design. Each step does no work for a
// request that failed an earlier one:
//
// 1. Method and size.
// 2. The Twilio signature (signature.ts). A forged request gets 403 and is
//    never parsed.
// 3. Shape. Anything but an inbound SMS is acknowledged and ignored.
// 4. The tenant (tenants.ts), from the called number only. A refusal gets
//    403 and no work is done.
// 5. The firm's database session (tenant-session.ts) and the firm's Agent
//    Connect instance (agent-connect.ts), each bound to that one firm.
// 6. The turn. The assistant's tools are bound to the firm and the sender
//    before the model runs (assistant.ts).
//
// The request is held open until the reply is sent, as in the Agent Connect
// on Workers blueprint this one extends. Answered event ids are remembered
// in the isolate only. A retry that arrives while the first turn is still
// running gets a 503, so Twilio sends it again.

import { createTenantChannels, type RecallMemory } from "./agent-connect";
import { answerSender, ruleBasedModel, type AssistantModel, type BoundTools } from "./assistant";
import { logSignature, signatureHeadersOf, signingConfigurationFrom, verifyTwilioSignature } from "./signature";
import { createTenantSessions, type TenantRecords } from "./tenant-session";
import { buildTenantTable, E164_PATTERN, isFirmNumber, routeToTenant } from "./tenants";

export const WEBHOOK_PATH = "/webhook";
const MAX_BODY_BYTES = 64 * 1024;
const REMEMBERED_EVENTS = 1_000;

export type WorkerBindings = Record<string, unknown>;

type InboundSms = { eventId: string; senderAddress: string; calledNumbers: string[]; configurationId: string | null };

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const log = (entry: Record<string, string | number>): void => console.log(JSON.stringify(entry));

/** The routing fields of an inbound SMS, or null for anything this route doesn't answer. Twilio sets every one of them. */
export const readInboundSms = (payload: unknown): InboundSms | null => {
  const event = payload as { eventType?: unknown; data?: Record<string, unknown> } | null;
  const data = event?.data;
  const author = data?.["author"] as { channel?: unknown; address?: unknown } | undefined;
  if (event?.eventType !== "COMMUNICATION_CREATED" || author?.channel !== "SMS") return null;
  const eventId = data?.["id"];
  if (typeof eventId !== "string" || eventId === "" || typeof author.address !== "string" || !E164_PATTERN.test(author.address)) return null;
  const recipients = Array.isArray(data?.["recipients"]) ? (data["recipients"] as { channel?: unknown; address?: unknown }[]) : [];
  const configurationId = data?.["configurationId"];
  return {
    eventId,
    senderAddress: author.address,
    calledNumbers: recipients.filter((recipient) => recipient.channel === "SMS" && typeof recipient.address === "string").map((recipient) => String(recipient.address)),
    configurationId: typeof configurationId === "string" && configurationId !== "" ? configurationId : null,
  };
};

const formatAppointment = (records: TenantRecords, appointment: Awaited<ReturnType<TenantRecords["nextAppointment"]>>): string => {
  if (!appointment) return `I couldn't find an upcoming appointment for this number at ${records.firmName}.`;
  const when = new Intl.DateTimeFormat("en-US", { timeZone: records.timeZone, weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(appointment.startsAt))
    .replace(/[\s\u202f](AM|PM)$/, (_match, half: string) => half.toLowerCase());
  return `${appointment.clientName}, your next appointment at ${records.firmName} is ${appointment.service} on ${when}.`;
};

/** The tools for one turn, bound to the routed firm's records and memory, and to the sender Twilio reported. */
const bindTools = (records: TenantRecords, recallMemory: RecallMemory, senderAddress: string, message: string): BoundTools => ({
  next_appointment: async () => formatAppointment(records, await records.nextAppointment(senderAddress)),
  recall_memory: async () => {
    const notes = await recallMemory(message);
    return notes.length === 0 ? "I don't have any notes from your earlier conversations." : `From your earlier conversations: ${notes.join(" ")}`;
  },
});

/** Builds the Worker. Tests pass a model. Everything else comes from the bindings. */
export const createWorker = (options: { model?: AssistantModel } = {}) => {
  const answered = new Set<string>();
  const inProgress = new Set<string>();
  let state: { table: ReturnType<typeof buildTenantTable>; sessions: ReturnType<typeof createTenantSessions>; channels: ReturnType<typeof createTenantChannels> } | null = null;

  const handleWebhook = async (request: Request, bindings: WorkerBindings): Promise<Response> => {
    if (request.method !== "POST") return json(405, { error: "method not allowed" });
    if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY_BYTES) return json(413, { error: "request body too large" });
    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) return json(413, { error: "request body too large" });

    const verdict = await verifyTwilioSignature(signingConfigurationFrom(bindings), {
      candidates: [{ url: request.url, parameters: {} }],
      ...signatureHeadersOf(request.headers),
      rawBody,
    });
    logSignature(WEBHOOK_PATH, verdict);
    if (!verdict.accepted) return json(403, { error: "forbidden" });

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return json(400, { error: "the body is not JSON" });
    }
    state ??= { table: buildTenantTable(bindings), sessions: createTenantSessions(bindings), channels: createTenantChannels(bindings) };
    const sms = readInboundSms(payload);
    if (sms === null || isFirmNumber(state.table, sms.senderAddress)) return json(200, { status: "ignored" });
    if (answered.has(sms.eventId)) return json(200, { status: "duplicate" });
    if (inProgress.has(sms.eventId)) return json(503, { error: "the reply is still being sent" });

    const decision = routeToTenant(state.table, sms);
    if (decision.kind === "refused") {
      log({ event: "tenant.refused", reason: decision.reason });
      return json(403, { error: "not routed" });
    }
    const route = decision.route;
    inProgress.add(sms.eventId);
    try {
      const records = await state.sessions(route);
      const channel = await state.channels(route);
      const model = options.model ?? ruleBasedModel;
      const outcome = await channel.deliver(payload, (message, recallMemory) =>
        answerSender({ model, firmName: records.firmName, message: message.text, tools: bindTools(records, recallMemory, sms.senderAddress, message.text) }),
      );
      if (outcome === "not_handed_over") return json(200, { status: "not_handed_over" });
    } catch (error) {
      log({ event: "sms.turn_failed", firm: route.slug, error: error instanceof Error ? error.message.slice(0, 120) : "unknown" });
      return json(500, { error: "the reply could not be sent" });
    } finally {
      inProgress.delete(sms.eventId);
    }
    answered.add(sms.eventId);
    if (answered.size > REMEMBERED_EVENTS) answered.delete(answered.values().next().value ?? "");
    log({ event: "sms.answered", firm: route.slug });
    return json(200, { status: "answered", firm: route.slug });
  };

  return {
    fetch: (request: Request, bindings: WorkerBindings): Promise<Response> =>
      new URL(request.url).pathname === WEBHOOK_PATH ? handleWebhook(request, bindings) : Promise.resolve(json(404, { error: "not found" })),
  } satisfies ExportedHandler<WorkerBindings>;
};

// The Workers runtime requires a default export for the module entry.
export default createWorker();
