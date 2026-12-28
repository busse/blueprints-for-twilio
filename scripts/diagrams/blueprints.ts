// The diagrams for the six blueprints. Each blueprint has a simple
// architecture picture and one picture of the kind that teaches its idea: a
// sequence for a call or a reminder, a boundary picture for tenants, a
// lifecycle for a receipt and for a conversation, a loop for supervision, and
// swim lanes for an approval. Every name matches the blueprint's own docs.

import { layoutSequence } from "./sequence";
import { LINE_HEIGHT, arrow, legend, node, note, region, step, svgDocument, text, textLines } from "./svg";

const TWILIO_RELAY = { kind: "twilio", title: ["Twilio", "Conversation", "Relay"] } as const;
const TWILIO_ORCHESTRATOR = { kind: "twilio", title: ["Twilio", "Conversation", "Orchestrator"] } as const;

/** A crossed-out path: a dashed line with a ring and a cross at its middle. */
const blocked = (from: readonly [number, number], to: readonly [number, number], label: readonly string[]): string => {
  const middleX = (from[0] + to[0]) / 2;
  const middleY = (from[1] + to[1]) / 2;
  return [
    `<path class="off" d="M${from[0]},${from[1]} L${to[0]},${to[1]}"/>`,
    `<circle class="bg" cx="${middleX}" cy="${middleY}" r="11"/>`,
    `<circle class="off" cx="${middleX}" cy="${middleY}" r="11" style="stroke-dasharray: none"/>`,
    `<path class="off" d="M${middleX - 5},${middleY - 5} L${middleX + 5},${middleY + 5} M${middleX + 5},${middleY - 5} L${middleX - 5},${middleY + 5}" style="stroke-dasharray: none; stroke-width: 2"/>`,
    textLines(middleX, middleY + 28, label, { anchor: "middle", className: "s off-text", halo: true }),
  ].join("\n  ");
};

// Twilio Agent Connect on Cloudflare Workers

export const workersArchitectureDiagram = (): string =>
  svgDocument({
    id: "workers-architecture",
    width: 820,
    height: 446,
    title: "Twilio Agent Connect on Cloudflare Workers",
    description:
      "A caller texts or calls the shop's Twilio phone number. A text goes to Twilio Conversation Orchestrator, which sends a text webhook to the Worker on Cloudflare Workers, and the Worker sends the reply back through the Conversation Orchestrator Actions API. " +
      "A call sends a voice webhook to the Worker, which hands it by CallSid to a Durable Object, one per call. Twilio Conversation Relay carries the call and exchanges it with the Durable Object over a WebSocket. " +
      "When a conversation ends, Twilio Conversation Intelligence sends a summary to the Worker. The Conversation Orchestrator configuration links a Twilio Conversation Memory store, which the blueprint recalls nothing from. Both the Worker and the Durable Object ask the assistant, a fact sheet and a model, for each reply.",
    body: [
      region({ x: 142, y: 16, width: 224, height: 376, label: "Twilio" }),
      region({ x: 478, y: 16, width: 326, height: 376, label: "Cloudflare Workers" }),
      node({ kind: "person", x: 16, y: 150, width: 120, height: 56, title: "Caller" }),
      node({ kind: "twilio", x: 170, y: 46, width: 180, height: 46, title: "Phone number" }),
      node({ kind: "twilio", x: 170, y: 116, width: 180, height: 50, title: ["Twilio Conversation", "Orchestrator"] }),
      node({ kind: "twilio", x: 170, y: 186, width: 180, height: 50, title: ["Twilio Conversation", "Intelligence"] }),
      node({ kind: "twilio", x: 170, y: 250, width: 180, height: 62, title: ["Twilio Conversation", "Memory"], lines: ["linked, never recalled"] }),
      node({ kind: "twilio", x: 170, y: 326, width: 180, height: 50, title: ["Twilio Conversation", "Relay"] }),
      node({ kind: "code", x: 492, y: 46, width: 160, height: 190, title: "Worker", lines: ["Agent Connect SDK,", "checks every", "signature"] }),
      node({ kind: "code", x: 492, y: 316, width: 160, height: 60, title: "Durable Object", lines: ["one per call"] }),
      node({ kind: "code", x: 672, y: 150, width: 120, height: 66, title: "Assistant", lines: ["fact sheet", "and model"] }),
      arrow({ points: [[136, 168], [150, 168], [150, 69], [168, 69]], label: "Text or call", labelAt: [76, 140] }),
      arrow({ points: [[260, 92], [260, 114]] }),
      text(268, 108, "texts", { className: "small muted", halo: true }),
      arrow({ points: [[170, 80], [160, 80], [160, 351], [168, 351]] }),
      text(136, 300, "calls", { anchor: "end", className: "small muted", halo: true }),
      arrow({ points: [[260, 166], [260, 184]] }),
      text(268, 180, "at the end", { className: "small muted", halo: true }),
      arrow({ points: [[350, 62], [490, 62]] }),
      text(422, 56, "Voice webhook", { anchor: "middle", className: "small ink", halo: true }),
      arrow({ points: [[350, 132], [490, 132]] }),
      text(422, 126, "Text webhook", { anchor: "middle", className: "small ink", halo: true }),
      arrow({ points: [[492, 152], [352, 152]] }),
      text(422, 168, "Reply", { anchor: "middle", className: "small ink", halo: true }),
      arrow({ points: [[350, 212], [490, 212]] }),
      text(422, 206, "Summary", { anchor: "middle", className: "small ink", halo: true }),
      arrow({ points: [[572, 236], [572, 314]], label: "By CallSid", labelAt: [580, 280], labelAnchor: "start" }),
      arrow({ points: [[350, 351], [490, 351]], both: true }),
      text(422, 343, "WebSocket", { anchor: "middle", className: "small ink", halo: true }),
      arrow({ points: [[652, 183], [670, 183]] }),
      arrow({ points: [[652, 346], [732, 346], [732, 218]] }),
      legend(16, 426, ["person", "twilio", "code"]),
    ],
  });

export const workersCallSequenceDiagram = (): string => {
  const layout = layoutSequence({
    width: 760,
    headerHeight: 74,
    participants: [
      { id: "caller", kind: "person", title: "Caller" },
      { id: "relay", ...TWILIO_RELAY },
      { id: "worker", kind: "code", title: "Worker" },
      { id: "call", kind: "code", title: ["Durable", "Object"], lines: ["one per call"] },
      { id: "orchestrator", ...TWILIO_ORCHESTRATOR },
    ],
    steps: [
      { type: "message", from: "caller", to: "relay", label: "Calls the shop's number" },
      { type: "message", from: "relay", to: "worker", label: "POST /twiml, signed" },
      { type: "self", at: "worker", label: ["Checks the signature,", "the account, the number"] },
      { type: "message", from: "worker", to: "call", label: "Incoming call" },
      { type: "message", from: "call", to: "orchestrator", label: "Creates the conversation" },
      { type: "message", from: "call", to: "relay", label: ["TwiML: greeting and a", "single-use socket token"] },
      { type: "message", from: "relay", to: "worker", label: "Opens the WebSocket" },
      { type: "message", from: "worker", to: "call", label: "Upgrade, token checked" },
      { type: "section", label: "Each turn, over the socket" },
      { type: "message", from: "relay", to: "call", label: "The caller's words, as text" },
      { type: "message", from: "call", to: "relay", label: "Reply as text, spoken by Twilio" },
      { type: "message", from: "relay", to: "call", label: "Interrupt: the rest is dropped" },
      { type: "section", label: "The end" },
      { type: "message", from: "call", to: "relay", label: "Goodbye, then the end message" },
      { type: "message", from: "relay", to: "worker", label: "Action callback, signed" },
      { type: "message", from: "worker", to: "relay", label: "TwiML that hangs up" },
      { type: "note", from: "caller", to: "orchestrator", lines: ["The Durable Object ends any call after 10 minutes, and closes", "the socket 10 seconds after its end message if Twilio hasn't."] },
    ],
    legend: ["person", "twilio", "code"],
  });
  return svgDocument({
    id: "workers-call",
    width: 760,
    height: layout.height,
    title: "A call through the Worker and its Durable Object",
    description:
      "A sequence with five participants: the caller, Twilio Conversation Relay, the Worker, the call's Durable Object, and Twilio Conversation Orchestrator. " +
      "The caller calls the shop's number, and Twilio posts the signed voice webhook to the Worker, which checks the signature, the account, and the number, and hands the incoming call to the Durable Object. " +
      "The Durable Object creates the conversation in Conversation Orchestrator and returns TwiML with the greeting and a single-use socket token. Conversation Relay opens the WebSocket through the Worker, which passes the upgrade to the Durable Object, where the token is checked. " +
      "In each turn the caller's words arrive as text, and the reply goes back as text that Twilio speaks. If the caller interrupts, the rest of the reply is dropped. " +
      "At the end the Durable Object says goodbye and sends the end message, Conversation Relay posts the signed action callback to the Worker, and the Worker answers with TwiML that hangs up. The Durable Object ends any call after 10 minutes, and closes the socket 10 seconds after its end message if Twilio hasn't.",
    body: layout.body,
  });
};

export const conversationLifecycleDiagram = (): string => {
  const stateWidth = 196;
  const states = [
    { x: 16, title: "Created", lines: ["when a call", "comes in"] },
    { x: 262, title: "Active", lines: ["each text-to-speech", "fragment is its own", "communication"] },
    { x: 508, title: "Closed", lines: ["when the call ends", "(voice statusTimeouts", "set to null)"] },
  ];
  return svgDocument({
    id: "conversation-lifecycle",
    width: 720,
    height: 352,
    title: "The life of a call's conversation",
    description:
      "Three states of a call's conversation in Twilio Conversation Orchestrator, left to right. Created, when a call comes in. Active, while the call runs, where each text-to-speech fragment is its own communication. " +
      "Closed, when the call ends, because setup sets the voice statusTimeouts to null. When it closes, Twilio Conversation Intelligence runs the end-of-conversation summary rule and posts the summary to the Worker. " +
      "An operator with the COMMUNICATION trigger would instead run on every fragment of every reply, so this blueprint uses the end-of-conversation trigger.",
    body: [
      region({ x: 8, y: 16, width: 704, height: 156, label: "Twilio Conversation Orchestrator" }),
      ...states.flatMap((state, index) => [
        node({ kind: "twilio", x: state.x, y: 52, width: stateWidth, height: 104, title: state.title, lines: state.lines }),
        step(index + 1, state.x + 4, 56),
      ]),
      arrow({ points: [[212, 104], [260, 104]] }),
      arrow({ points: [[458, 104], [506, 104]] }),
      node({ kind: "twilio", x: 508, y: 202, width: stateWidth, height: 68, title: ["Twilio Conversation", "Intelligence"], lines: ["summary rule"] }),
      node({ kind: "code", x: 226, y: 202, width: stateWidth, height: 68, title: "Worker", lines: ["POST /intelligence-webhook"] }),
      arrow({ points: [[606, 156], [606, 200]], label: "at the end", labelAt: [614, 184], labelAnchor: "start" }),
      arrow({ points: [[508, 236], [424, 236]], label: "Summary", labelAt: [466, 228] }),
      note(16, 202, 196, ["A COMMUNICATION trigger", "would run on every", "fragment of every reply."], "warn"),
      legend(16, 330, ["twilio", "code"]),
    ],
  });
};

// Multi-tenant Twilio Agent Connect

export const multiTenantArchitectureDiagram = (): string =>
  svgDocument({
    id: "multi-tenant-architecture",
    width: 880,
    height: 444,
    title: "Multi-tenant Twilio Agent Connect architecture",
    description:
      "A client texts a firm's number, Juniper Row's or Ashgrove's. Twilio Conversation Orchestrator, with one configuration per firm, posts a signed webhook to the Worker on Cloudflare Workers. " +
      "The Worker checks the signature and decides the firm from the number that was texted. The message goes to that firm only: to its own Agent Connect instance, which recalls only that firm's Twilio Conversation Memory store, and to Supabase, where the Worker is signed in as the firm's agent account and row-level security returns that firm's rows only.",
    body: [
      region({ x: 136, y: 16, width: 208, height: 280, label: "Twilio" }),
      region({ x: 404, y: 16, width: 280, height: 280, label: "Cloudflare Workers" }),
      region({ x: 744, y: 16, width: 120, height: 280, label: "Twilio" }),
      region({ x: 404, y: 316, width: 460, height: 84, label: "Supabase", labelAnchor: "end" }),
      node({ kind: "person", x: 16, y: 112, width: 106, height: 56, title: "Client" }),
      node({ kind: "twilio", x: 150, y: 50, width: 180, height: 46, title: ["Juniper Row", "number"] }),
      node({ kind: "twilio", x: 150, y: 106, width: 180, height: 46, title: ["Ashgrove", "number"] }),
      node({ kind: "twilio", x: 150, y: 196, width: 180, height: 56, title: ["Twilio Conversation", "Orchestrator"], lines: [] }),
      node({ kind: "code", x: 418, y: 50, width: 120, height: 230, title: "Worker", lines: ["checks the", "signature, then", "takes the firm", "from the", "called number"] }),
      node({ kind: "twilio", x: 558, y: 70, width: 112, height: 70, title: ["Agent", "Connect"], lines: ["Juniper Row"] }),
      node({ kind: "twilio", x: 558, y: 190, width: 112, height: 70, title: ["Agent", "Connect"], lines: ["Ashgrove"] }),
      node({ kind: "twilio", x: 756, y: 64, width: 96, height: 82, title: ["Memory", "store"], lines: ["Juniper Row"] }),
      node({ kind: "twilio", x: 756, y: 184, width: 96, height: 82, title: ["Memory", "store"], lines: ["Ashgrove"] }),
      node({ kind: "database", x: 418, y: 334, width: 432, height: 56, title: "Row-level security, deny by default" }),
      arrow({ points: [[122, 140], [136, 140], [136, 73], [148, 73]] }),
      arrow({ points: [[136, 129], [148, 129]] }),
      arrow({ points: [[240, 152], [240, 194]] }),
      arrow({ points: [[330, 224], [416, 224]] }),
      text(374, 214, "signed", { anchor: "middle", className: "small ink", halo: true }),
      arrow({ points: [[538, 105], [556, 105]] }),
      arrow({ points: [[538, 225], [556, 225]] }),
      arrow({ points: [[670, 105], [754, 105]], label: "recall", labelAt: [714, 97] }),
      arrow({ points: [[670, 225], [754, 225]], label: "recall", labelAt: [714, 217] }),
      arrow({ points: [[478, 280], [478, 332]] }),
      text(486, 310, "as the firm's agent account", { className: "small ink", halo: true }),
      legend(16, 424, ["person", "twilio", "code", "database"]),
    ],
  });

export const tenantBoundariesDiagram = (): string => {
  const firmColumn = (x: number, name: string): string[] => [
    region({ x, y: 16, width: 240, height: 470, label: name, kind: "tenant" }),
    node({ kind: "twilio", x: x + 20, y: 50, width: 200, height: 40, title: "Phone number" }),
    node({ kind: "twilio", x: x + 20, y: 100, width: 200, height: 50, title: ["Conversation", "Configuration"] }),
    node({ kind: "twilio", x: x + 20, y: 214, width: 200, height: 56, title: ["Agent Connect", "instance"], lines: [] }),
    node({ kind: "twilio", x: x + 20, y: 310, width: 200, height: 56, title: ["Conversation", "Memory store"] }),
    node({ kind: "database", x: x + 20, y: 400, width: 200, height: 70, title: "The firm's rows", lines: ["as its agent account"] }),
    arrow({ points: [[x + 120, 270], [x + 120, 308]], label: "recall", labelAt: [x + 128, 294], labelAnchor: "start" }),
  ];
  return svgDocument({
    id: "tenant-boundaries",
    width: 760,
    height: 540,
    title: "Where the boundary between two firms sits",
    description:
      "Two firm boundaries, Juniper Row on the left and Ashgrove on the right, with the shared parts between them. Inside each boundary are the firm's phone number, its Conversation Configuration, its own Agent Connect instance, its Twilio Conversation Memory store, and its rows in Supabase, read as the firm's agent account. " +
      "Between them, Twilio Conversation Orchestrator and the Worker are shared. The Worker takes the firm only from the number that was texted, and refuses anything else with 403. It sends each message into one firm's boundary. " +
      "The Agent Connect instance recalls only its own firm's memory store. There's no path from one firm's instance to the other firm's store, or from one firm's agent account to the other's rows. " +
      "The model's tools are bound to the firm before it runs, and its arguments are dropped, so it can't choose a firm. " +
      "The claim test checks the crossed-out path against a fake Conversation Memory service. On a real Twilio account, Visitline's memory isolation proof checked that two firms' stores keep their items apart, once, by a script, on December 11, 2026.",
    body: [
      ...firmColumn(16, "Juniper Row"),
      ...firmColumn(504, "Ashgrove"),
      node({ kind: "twilio", x: 280, y: 60, width: 200, height: 56, title: ["Twilio Conversation", "Orchestrator"], lines: [] }),
      node({ kind: "code", x: 280, y: 160, width: 200, height: 104, title: "Worker", lines: ["takes the firm from", "the called number only,", "or answers 403"] }),
      arrow({ points: [[236, 88], [278, 88]] }),
      arrow({ points: [[524, 70], [482, 80]] }),
      arrow({ points: [[380, 116], [380, 158]] }),
      arrow({ points: [[280, 230], [238, 236]], label: "one firm", labelAt: [248, 204], labelAnchor: "end" }),
      arrow({ points: [[480, 230], [522, 236]], label: "or the other", labelAt: [512, 204], labelAnchor: "start" }),
      blocked([236, 248], [524, 338], ["no path across"]),
      note(280, 400, 200, ["Tools are bound to the", "firm before the model", "runs. Its arguments", "are dropped."]),
      legend(16, 516, ["twilio", "code", "database", "tenant"]),
    ],
  });
};

// Outbound reminders and rescheduling

export const remindersArchitectureDiagram = (): string =>
  svgDocument({
    id: "reminders-architecture",
    width: 760,
    height: 530,
    title: "How a reminder becomes a call in the outbound reminders blueprint",
    description:
      "The reminders job, a cron on a Cloudflare Worker that runs every minute, asks the Postgres function reminders_release which reminders may go. Postgres checks consent, opt-outs, the fixed contact hours, and the business's quiet hours, and releases each reminder once. " +
      "The job asks Twilio Programmable Voice, through the Call resource, to place a call from the business's number, and Twilio rings the customer. When the customer answers, Twilio sends a signed webhook to the Worker's outbound call routes, which hand the call to the call object, a Durable Object for each call. " +
      "The call object and the customer talk through Twilio Conversation Relay. The call object handles a request to stop and the identity check in code, then rescheduling. Only after the call records the customer's yes does it reach reminder_visit, open_times, and appointment_reschedule, which books only an open time.",
    body: [
      region({ x: 16, y: 16, width: 250, height: 336, label: "Cloudflare Workers" }),
      region({ x: 320, y: 16, width: 220, height: 336, label: "Twilio" }),
      region({ x: 16, y: 372, width: 728, height: 118, label: "Supabase Postgres", labelAnchor: "end" }),
      node({ kind: "code", x: 32, y: 46, width: 218, height: 56, title: "Reminders job", lines: ["cron, every minute"] }),
      node({ kind: "code", x: 32, y: 160, width: 218, height: 64, title: "Outbound call routes", lines: ["signature, then the call"] }),
      node({ kind: "code", x: 32, y: 250, width: 218, height: 88, title: "Call object", lines: ["one per call: stop and", "identity check in code,", "then rescheduling"] }),
      node({ kind: "twilio", x: 336, y: 46, width: 188, height: 56, title: ["Twilio Programmable", "Voice"], lines: [] }),
      node({ kind: "twilio", x: 336, y: 266, width: 188, height: 56, title: ["Twilio Conversation", "Relay"] }),
      node({ kind: "person", x: 604, y: 156, width: 140, height: 56, title: "Customer" }),
      node({ kind: "database", x: 32, y: 400, width: 300, height: 76, title: "reminders_release", lines: ["consent, opt-out, contact and quiet hours"] }),
      node({ kind: "database", x: 360, y: 400, width: 370, height: 76, title: "Only after the yes", lines: ["reminder_visit, open_times, appointment_reschedule"] }),
      arrow({ points: [[250, 74], [334, 74]] }),
      text(293, 66, "call", { anchor: "middle", className: "small ink", halo: true }),
      arrow({ points: [[32, 74], [24, 74], [24, 380], [60, 380], [60, 398]] }),
      text(34, 136, "which may go?", { className: "small muted" }),
      arrow({ points: [[524, 74], [674, 74], [674, 154]], label: "Rings", labelAt: [599, 66] }),
      arrow({ points: [[430, 102], [430, 132], [141, 132], [141, 158]], label: "Answered, signed", labelAt: [200, 126] }),
      arrow({ points: [[141, 224], [141, 248]] }),
      arrow({ points: [[250, 294], [334, 294]], both: true }),
      arrow({ points: [[524, 294], [674, 294], [674, 214]], both: true, label: "Speech", labelAt: [599, 286] }),
      arrow({ points: [[200, 338], [200, 362], [545, 362], [545, 398]] }),
      legend(16, 512, ["person", "twilio", "code", "database"]),
    ],
  });

export const reminderSequenceDiagram = (): string => {
  const layout = layoutSequence({
    width: 760,
    headerHeight: 74,
    participants: [
      { id: "job", kind: "code", title: ["Reminders", "job"], lines: ["cron"] },
      { id: "database", kind: "database", title: "Postgres" },
      { id: "voice", kind: "twilio", title: ["Twilio", "Programmable", "Voice"] },
      { id: "call", kind: "code", title: ["Worker and", "call object"] },
      { id: "customer", kind: "person", title: "Customer" },
    ],
    steps: [
      { type: "message", from: "job", to: "database", label: "reminders_release" },
      { type: "message", from: "database", to: "job", label: ["Only the ones every", "rule allows, each once"] },
      { type: "message", from: "job", to: "voice", label: "Place a call" },
      { type: "message", from: "voice", to: "customer", label: "Rings" },
      { type: "message", from: "voice", to: "call", label: "Answered, signed" },
      { type: "message", from: "call", to: "database", label: "This reminder, this call?" },
      { type: "section", label: "Spoken through Twilio Conversation Relay" },
      { type: "message", from: "call", to: "customer", label: "“Is this Perpetua Vane?”" },
      { type: "message", from: "customer", to: "call", label: "“Yes, this is Perpetua.”" },
      { type: "self", at: "call", label: ["Identity check", "in code"] },
      { type: "message", from: "call", to: "database", label: ["Records the yes,", "then reads the visit"] },
      { type: "message", from: "call", to: "customer", label: "The visit. Does it still work?" },
      { type: "message", from: "customer", to: "call", label: "“Could we move it?”" },
      { type: "message", from: "call", to: "database", label: "open_times" },
      { type: "message", from: "customer", to: "call", label: "“The second one.”" },
      { type: "message", from: "call", to: "database", label: "appointment_reschedule" },
      { type: "note", from: "job", to: "customer", tone: "warn", lines: ["Run against a fake Twilio and a real local Postgres.", "No real call has been placed through this blueprint."] },
    ],
    legend: ["person", "twilio", "code", "database"],
  });
  return svgDocument({
    id: "reminder-sequence",
    width: 760,
    height: layout.height,
    title: "A reminder call from the release to the rebooking",
    description:
      "A sequence with five participants: the reminders job on the cron, Postgres, Twilio Programmable Voice, the Worker and the call object, and the customer. " +
      "The job calls reminders_release, and Postgres returns only the reminders every rule allows, each once. The job asks Twilio to place a call, and the phone rings. When it's answered, Twilio sends a signed webhook to the Worker, and the call object asks Postgres whether this reminder is being placed on this call. " +
      "The call object talks with her through Twilio Conversation Relay. It asks for Perpetua Vane by name. She says yes, and the identity check runs in code. The call records the yes, and only then reads the visit and asks whether it still works. She asks to move it, the call lists open times, she picks the second one, and appointment_reschedule books it. " +
      "This ran against a fake Twilio and a real local Postgres. No real call has been placed through this blueprint.",
    body: layout.body,
  });
};

// Per-conversation receipts

export const receiptsArchitectureDiagram = (): string =>
  svgDocument({
    id: "receipts-architecture",
    width: 760,
    height: 360,
    title: "Per-conversation receipts architecture",
    description:
      "The turn handler in a platform blueprint's Worker sends each model call's usage, each text, and each memory recall to the meter, one per conversation. Between texts, the meter's figures are saved in D1. When the conversation ends, they go to prepareReceipt, which prices them with the versioned price list and the cost function and inserts one row into the receipts table in D1, written once and never changed. " +
      "The cost per outcome report reads the receipts, and can re-estimate them under any price list version. The usage report reads the receipts beside Twilio usage records.",
    body: [
      region({ x: 16, y: 16, width: 188, height: 110, label: "Platform blueprint's Worker" }),
      region({ x: 216, y: 16, width: 528, height: 290, label: "This blueprint" }),
      node({ kind: "code", x: 32, y: 50, width: 148, height: 60, title: "Turn handler" }),
      node({ kind: "code", x: 232, y: 50, width: 150, height: 60, title: "Meter", lines: ["one per conversation"] }),
      node({ kind: "database", x: 232, y: 162, width: 150, height: 76, title: "Figures in D1", lines: ["between texts"] }),
      node({ kind: "code", x: 412, y: 50, width: 150, height: 60, title: "prepareReceipt" }),
      node({ kind: "code", x: 412, y: 150, width: 150, height: 60, title: "Price list", lines: ["versioned"] }),
      node({ kind: "database", x: 590, y: 42, width: 140, height: 76, title: "Receipts in D1", lines: ["written once"] }),
      node({ kind: "code", x: 590, y: 150, width: 140, height: 60, title: "Cost per", lines: ["outcome report"] }),
      node({ kind: "code", x: 590, y: 232, width: 140, height: 60, title: "Usage report" }),
      node({ kind: "external", x: 412, y: 232, width: 150, height: 60, title: ["Twilio usage", "records"] }),
      arrow({ points: [[180, 80], [230, 80]] }),
      textLines(30, 146, ["sends usage, texts,", "and recalls"], { className: "small muted" }),
      arrow({ points: [[287, 110], [287, 160]] }),
      arrow({ points: [[327, 162], [327, 112]] }),
      arrow({ points: [[382, 80], [410, 80]] }),
      text(396, 132, "at the end", { anchor: "middle", className: "small muted", halo: true }),
      arrow({ points: [[562, 80], [588, 80]] }),
      arrow({ points: [[487, 150], [487, 112]] }),
      arrow({ points: [[660, 118], [660, 148]] }),
      arrow({ points: [[562, 180], [588, 180]] }),
      text(575, 228, "re-estimate under any version", { anchor: "middle", className: "small muted", halo: true }),
      arrow({ points: [[738, 104], [738, 262], [732, 262]] }),
      arrow({ points: [[562, 262], [588, 262]] }),
      legend(16, 340, ["code", "database", "external"], { external: "Outside data" }),
    ],
  });

export const receiptLifecycleDiagram = (): string => {
  const x = 140;
  const width = 330;
  const stages = [
    { y: 20, title: "Meter created", lines: ["for one model, at the first text"] },
    { y: 104, title: "Counting", lines: ["each text in and out, each model call's", "usage as reported, each memory recall.", "Saved in D1 after each text."] },
    { y: 224, title: "Finished", lines: ["at the last text. A figure nobody", "reported stays null."] },
    { y: 326, title: "Priced", lines: ["under the price list version in", "effect on the end date, in whole", "micro-dollars"] },
    { y: 446, title: "Written once", lines: ["one row in D1. Triggers refuse", "any change or replacement."] },
    { y: 548, title: "Read", lines: ["cost per outcome, re-estimated", "under any version if you ask"] },
  ];
  const body: string[] = [];
  stages.forEach((stage, index) => {
    const height = 40 + stage.lines.length * LINE_HEIGHT;
    body.push(node({ kind: index === 4 ? "database" : "code", x, y: stage.y, width, height, title: stage.title, lines: stage.lines }));
    body.push(step(index + 1, x - 18, stage.y + height / 2));
    const next = stages[index + 1];
    if (next !== undefined) body.push(arrow({ points: [[x + width / 2, stage.y + height], [x + width / 2, next.y - 2]] }));
  });
  body.push(
    arrow({ points: [[x + width, 130], [x + width + 40, 130], [x + width + 40, 160], [x + width + 2, 160]] }),
    textLines(x + width + 48, 140, ["each text"], { className: "small muted", halo: true }),
    note(500, 334, 204, ["A null figure costs", "nothing and marks the", "receipt partial, so the", "report calls its totals", "incomplete."], "warn"),
    arrow({ points: [[500, 368], [472, 368]] }),
    legend(16, 658, ["code", "database"]),
  );
  return svgDocument({
    id: "receipt-lifecycle",
    width: 720,
    height: 676,
    title: "The life of a receipt",
    description:
      "Six stages from top to bottom. 1, the meter is created for one model, at the first text. 2, it counts each text in and out, each model call's usage as the provider reported it, and each memory recall, and its figures are saved in D1 after each text. " +
      "3, it's finished at the last text, and a figure nobody reported stays null. 4, the figures are priced under the price list version in effect on the end date, in whole micro-dollars, and a null figure costs nothing and marks the receipt partial, so the report calls its totals incomplete. " +
      "5, the receipt is written once as one row in D1, and triggers refuse every update, delete, and replacement. 6, the reports read it as cost per outcome, and can re-estimate it under any version.",
    body,
  });
};

// Supervision loop

export const supervisionArchitectureDiagram = (): string =>
  svgDocument({
    id: "supervision-architecture",
    width: 840,
    height: 420,
    title: "Supervision loop architecture",
    description:
      "A policyholder's message reaches the turn in a platform blueprint's channel, which guards the assistant's tools and books through the appointment_reschedule function in Supabase as the firm's agent. " +
      "When the conversation ends, Twilio Conversation Intelligence runs two operators and posts their signed results to the Worker's webhook, which checks the signature, reads the results strictly, and records a flag by a fixed rule. " +
      "A supervisor rules on the flag. A ruling publishes typed guidance, a kind with typed parameters and no free text. The turn reads the guidance at every turn, and appointment_reschedule checks it again.",
    body: [
      region({ x: 190, y: 16, width: 220, height: 110, label: "Platform blueprint's channel" }),
      region({ x: 480, y: 16, width: 344, height: 110, label: "Twilio" }),
      region({ x: 480, y: 150, width: 344, height: 110, label: "Cloudflare Workers" }),
      region({ x: 190, y: 150, width: 220, height: 220, label: "Supabase, row-level security" }),
      node({ kind: "person", x: 16, y: 54, width: 120, height: 56, title: "Policy-", lines: ["holder"] }),
      node({ kind: "code", x: 206, y: 46, width: 188, height: 64, title: "Turn", lines: ["guidance guard at the tools"] }),
      node({ kind: "twilio", x: 496, y: 46, width: 312, height: 64, title: "Twilio Conversation Intelligence", lines: ["two operators, enum and boolean results"] }),
      node({ kind: "code", x: 496, y: 180, width: 312, height: 64, title: "POST /intelligence-webhook", lines: ["signature, strict reader, fixed rule"] }),
      node({ kind: "database", x: 206, y: 180, width: 188, height: 50, title: "Flags and rulings" }),
      node({ kind: "database", x: 206, y: 244, width: 188, height: 50, title: "Typed guidance" }),
      node({ kind: "database", x: 206, y: 306, width: 188, height: 50, title: "appointment_reschedule" }),
      node({ kind: "person", x: 16, y: 180, width: 120, height: 56, title: "Super-", lines: ["visor"] }),
      arrow({ points: [[136, 82], [204, 82]] }),
      arrow({ points: [[394, 70], [494, 70]], label: "ends", labelAt: [445, 62], style: "off" }),
      arrow({ points: [[652, 110], [652, 178]], label: "signed results", labelAt: [660, 150], labelAnchor: "start" }),
      arrow({ points: [[496, 205], [396, 205]], label: "flag", labelAt: [450, 197] }),
      arrow({ points: [[136, 208], [204, 208]] }),
      text(157, 200, "rules", { anchor: "middle", className: "small ink", halo: true }),
      arrow({ points: [[300, 230], [300, 242]] }),
      arrow({ points: [[394, 269], [420, 269], [420, 96], [396, 96]], label: ["read", "each turn"], labelAt: [430, 296], labelAnchor: "start" }),
      arrow({ points: [[300, 294], [300, 304]] }),
      arrow({ points: [[206, 98], [178, 98], [178, 331], [204, 331]], label: "books", labelAt: [170, 300], labelAnchor: "end" }),
      legend(16, 400, ["person", "twilio", "code", "database"], { off: "When the conversation ends" }),
    ],
  });

export const supervisionLoopDiagram = (): string => {
  const centerX = 360;
  const centerY = 300;
  const radius = 210;
  const stations = [
    { angle: -90, kind: "code", title: "A conversation", lines: ["books the first open time"] },
    { angle: -30, kind: "twilio", title: ["Twilio Conversation", "Intelligence"], lines: ["two operators at the end"] },
    { angle: 30, kind: "code", title: "Fixed rule", lines: ["raises a flag from the", "operators' fixed values"] },
    { angle: 90, kind: "person", title: "Supervisor", lines: ["rules: a problem"] },
    { angle: 150, kind: "database", title: "Typed guidance", lines: ["a kind and typed", "parameters, no free text"] },
    { angle: 210, kind: "code", title: "The next conversation", lines: ["offers and books only", "times the guidance allows"] },
  ] as const;
  const boxWidth = 210;
  const boxHeight = 84;
  const body: string[] = [`<circle class="lifeline" cx="${centerX}" cy="${centerY}" r="${radius}" fill="none"/>`];
  const positions = stations.map((station) => {
    const radians = (station.angle * Math.PI) / 180;
    return [centerX + radius * Math.cos(radians), centerY + radius * Math.sin(radians)] as const;
  });
  stations.forEach((station, index) => {
    const from = positions[index];
    const to = positions[(index + 1) % positions.length];
    if (from === undefined || to === undefined) return;
    const nextStation = stations[(index + 1) % stations.length];
    const clearance = (angle: number): number => (Math.abs(Math.abs(angle) - 90) < 1 ? 31 : 16);
    const startAngle = ((station.angle + clearance(station.angle)) * Math.PI) / 180;
    const endAngle = ((station.angle + 60 - clearance(nextStation?.angle ?? 0)) * Math.PI) / 180;
    const start = [centerX + radius * Math.cos(startAngle), centerY + radius * Math.sin(startAngle)];
    const end = [centerX + radius * Math.cos(endAngle), centerY + radius * Math.sin(endAngle)];
    body.push(`<path class="line" d="M${start[0]?.toFixed(1)},${start[1]?.toFixed(1)} A${radius},${radius} 0 0 1 ${end[0]?.toFixed(1)},${end[1]?.toFixed(1)}" marker-end="url(#head)"/>`);
  });
  stations.forEach((station, index) => {
    const position = positions[index];
    if (position === undefined) return;
    body.push(node({ kind: station.kind, x: position[0] - boxWidth / 2, y: position[1] - boxHeight / 2, width: boxWidth, height: boxHeight, title: station.title, lines: station.lines }));
    body.push(step(index + 1, position[0] - boxWidth / 2 + 4, position[1] - boxHeight / 2 + 4));
  });
  body.push(
    textLines(centerX, centerY - 26, ["The ruling changes what", "the code allows. No text a", "person typed reaches", "the model."], { anchor: "middle", className: "s ink" }),
    legend(16, 600, ["person", "twilio", "code", "database"]),
  );
  return svgDocument({
    id: "supervision-loop",
    width: 720,
    height: 618,
    title: "The supervision loop",
    description:
      "Six steps around a circle. 1, a conversation books the first open time. 2, when it ends, Twilio Conversation Intelligence runs two operators. 3, a fixed rule raises a flag from the operators' fixed values. " +
      "4, a supervisor rules that it was a problem. 5, the ruling publishes typed guidance, a kind with typed parameters and no free text. 6, the next conversation offers and books only times the guidance allows, and the loop starts again. " +
      "In the middle: the ruling changes what the code allows, and no text a person typed reaches the model.",
    body,
  });
};

// Human approval over A2H

type LaneStep = { lane: number; lines: readonly string[]; tone?: "warn" };

export const approvalSwimLanesDiagram = (): string => {
  const lanes = [
    { kind: "person", title: "Customer" },
    { kind: "code", title: "Assistant" },
    { kind: "database", title: "Supabase" },
    { kind: "code", title: "Worker" },
    { kind: "person", title: ["Supervisor", "and passkey"] },
  ] as const;
  const width = 800;
  const left = 16;
  const laneWidth = (width - 32) / lanes.length;
  const top = 92;
  const steps: LaneStep[] = [
    { lane: 0, lines: ["“Could you come", "Saturday at 10am?”"] },
    { lane: 1, lines: ["Tries the", "reschedule"] },
    { lane: 2, lines: ["Refuses: weekend", "(VL001)"] },
    { lane: 1, lines: ["Files a proposal", "with evidence"] },
    { lane: 2, lines: ["Sets a 4-hour", "deadline, default", "decline"] },
    { lane: 0, lines: ["Hears a supervisor", "has until then"] },
    { lane: 4, lines: ["Selects", "Approve proposal"] },
    { lane: 2, lines: ["Issues a single-", "use challenge"] },
    { lane: 4, lines: ["Unlocks the", "passkey, which", "signs it"] },
    { lane: 3, lines: ["Checks signature", "and counter, signs", "an attestation"] },
    { lane: 2, lines: ["Checks it, spends", "the challenge,", "decides, audits"] },
  ];
  const body: string[] = [];
  lanes.forEach((lane, index) => {
    const x = left + index * laneWidth;
    body.push(node({ kind: lane.kind, x: x + 6, y: 16, width: laneWidth - 12, height: 62, title: lane.title }));
  });
  let previous: [number, number] | undefined;
  let y = top;
  steps.forEach((laneStep, index) => {
    const x = left + laneStep.lane * laneWidth + 10;
    const boxWidth = laneWidth - 20;
    const height = 18 + laneStep.lines.length * LINE_HEIGHT;
    body.push(`<rect class="${lanes[laneStep.lane]?.kind ?? "code"}" x="${x}" y="${y}" width="${boxWidth}" height="${height}" rx="6"/>`);
    body.push(textLines(x + boxWidth / 2, y + 22, laneStep.lines, { anchor: "middle", className: "s ink" }));
    body.push(step(index + 1, x, y));
    const anchor: [number, number] = [x + boxWidth / 2, y];
    if (previous !== undefined) {
      const [previousX, previousBottom] = previous;
      body.push(arrow({ points: [[previousX, previousBottom], [previousX, (previousBottom + y) / 2], [anchor[0], (previousBottom + y) / 2], [anchor[0], y - 2]] }));
    }
    previous = [anchor[0], y + height];
    y += height + 30;
  });
  const bottom = y;
  lanes.forEach((_, index) => {
    if (index > 0) body.unshift(`<path class="lifeline" d="M${left + index * laneWidth},${top} V${bottom - 20}"/>`);
  });
  body.push(
    note(left + 2 * laneWidth + 10, bottom, laneWidth * 2 - 20, ["If nobody decides by the deadline,", "the Worker's cron applies the", "default, which is always decline."], "warn"),
    note(left + 10, bottom, laneWidth * 2 - 20, ["Tested with a virtual authenticator.", "One person used a real passkey."]),
    legend(16, bottom + 90, ["person", "code", "database"]),
  );
  return svgDocument({
    id: "approval-lanes",
    width,
    height: bottom + 108,
    title: "An approval, lane by lane",
    description:
      "Five lanes, left to right: the customer, the assistant, Supabase, the Worker, and the supervisor with a passkey. The steps run top to bottom. " +
      "1, the customer asks to come Saturday at 10am. 2, the assistant tries the reschedule. 3, Supabase refuses it as a weekend, VL001. 4, the assistant files a proposal with evidence. 5, Supabase sets a 4-hour deadline and a default of decline. 6, the customer hears that a supervisor has until then. " +
      "7, the supervisor selects Approve proposal. 8, Supabase issues a single-use challenge. 9, the supervisor unlocks the passkey, which signs it. 10, the Worker checks the signature and the counter and signs an attestation. 11, Supabase checks the attestation, spends the challenge, decides, and writes an audit row. " +
      "If nobody decides by the deadline, the Worker's cron applies the default, which is always decline. The blueprint was tested with a virtual authenticator, and one person has used a real passkey.",
    body,
  });
};

export const approvalArchitectureDiagram = (): string =>
  svgDocument({
    id: "approval-architecture",
    width: 760,
    height: 406,
    title: "Human approval over A2H, architecture",
    description:
      "A customer texts the assistant, which signs in to Supabase as the business's agent account, tries to reschedule, and when the database refuses a slot outside policy, files a proposal through Supabase's audited functions. " +
      "A supervisor's browser signs a single-use challenge with a passkey and sends the assertion to the Cloudflare Worker. The Worker verifies the passkey and sends an attested decision to the database as the supervisor, and the database checks the attestation, spends the challenge, and records the decision. " +
      "A cron on the Worker runs every minute and applies each expired proposal's default, which is always decline.",
    body: [
      region({ x: 400, y: 104, width: 344, height: 160, label: "Cloudflare Workers" }),
      region({ x: 150, y: 288, width: 594, height: 74, label: "" }),
      node({ kind: "person", x: 16, y: 40, width: 120, height: 56, title: "Customer" }),
      node({ kind: "code", x: 166, y: 32, width: 200, height: 72, title: "Assistant", lines: ["as the agent account"] }),
      node({ kind: "person", x: 580, y: 20, width: 150, height: 56, title: "Supervisor", lines: ["and passkey"] }),
      node({ kind: "code", x: 416, y: 134, width: 312, height: 64, title: "Approval pages and passkey check", lines: ["verifies, then signs an attestation"] }),
      node({ kind: "code", x: 416, y: 210, width: 150, height: 44, title: "Cron", lines: [] }),
      node({ kind: "database", x: 166, y: 296, width: 562, height: 56, title: "Supabase: audited functions and row-level security" }),
      arrow({ points: [[136, 68], [164, 68]], label: "text", labelAt: [150, 60] }),
      arrow({ points: [[266, 104], [266, 294]], label: ["reschedule, then", "file a proposal"], labelAt: [274, 190], labelAnchor: "start" }),
      arrow({ points: [[655, 76], [655, 132]], label: "passkey assertion", labelAt: [647, 94], labelAnchor: "end" }),
      arrow({ points: [[700, 198], [700, 294]], label: ["attested decision,", "as the supervisor"], labelAt: [692, 228], labelAnchor: "end" }),
      arrow({ points: [[491, 254], [491, 294]], label: "apply defaults", labelAt: [499, 278], labelAnchor: "start" }),
      legend(16, 390, ["person", "code", "database"]),
    ],
  });
