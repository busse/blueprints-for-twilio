// The Worker. It answers Twilio's POST /intelligence-webhook here, and hands
// every other request to the supervisor's pages (./app.ts). The conversation
// itself runs in the platform blueprint's channel, which calls handleTurn
// (./turn.ts) with a port from ./database.ts.
//
// Bindings it reads, all strings:
//   FIRM_SLUGS                         the firms this Worker serves, such as "quarrystone,cobalt-fen"
//   AGENT_ACCOUNT_EMAIL_<FIRM>         each firm's agent account, with <FIRM> the slug in capitals
//   AGENT_ACCOUNT_PASSWORD_<FIRM>      and underscores, such as AGENT_ACCOUNT_PASSWORD_COBALT_FEN
//   SUPABASE_URL, SUPABASE_ANON_KEY    the database and its public key. Never the service role key.
//   TWILIO_WEBHOOK_SIGNING_KEY_ID, TWILIO_WEBHOOK_SIGNING_SECRET, TWILIO_AUTH_TOKEN, PUBLIC_DOMAIN
//
// Finding the firm: the Worker signs in as each firm's agent (once per
// isolate, until a minute before the session expires) and asks whether that
// firm's channel handled the conversation. Row-level security answers for
// each firm separately, and a unique index keeps a conversation id in one
// firm at most. The firm whose agent finds it records the flags.

import { app } from "./app";
import { holdsConversation, recordFlag, signIn, type Session } from "./database";
import { handleIntelligenceWebhook, INTELLIGENCE_WEBHOOK_PATH, type FirmLookup, type WebhookDependencies } from "./intelligence-webhook";
import type { PageBindings } from "./session";
import { signingConfigurationFrom } from "./signature";

type Bindings = Readonly<Record<string, unknown>>;

const text = (bindings: Bindings, key: string): string => (typeof bindings[key] === "string" ? (bindings[key] as string).trim() : "");

export const firmSlugsFrom = (bindings: Bindings): string[] =>
  text(bindings, "FIRM_SLUGS").split(",").map((slug) => slug.trim()).filter((slug) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug));

const sessions = new Map<string, Promise<Session>>();

/** The firm's agent session, cached per isolate. A failed sign-in isn't cached. */
const agentSession = async (bindings: Bindings, slug: string): Promise<Session> => {
  const cached = await sessions.get(slug)?.catch(() => null);
  if (cached && cached.expiresAtMs - 60_000 > Date.now()) return cached;
  const suffix = slug.toUpperCase().replace(/-/g, "_");
  const credentials = { email: text(bindings, `AGENT_ACCOUNT_EMAIL_${suffix}`), password: text(bindings, `AGENT_ACCOUNT_PASSWORD_${suffix}`) };
  if (credentials.email === "" || credentials.password === "") throw new Error("the firm's agent account is not configured");
  const pending = signIn(text(bindings, "SUPABASE_URL"), text(bindings, "SUPABASE_ANON_KEY"), credentials, { slug, role: "agent" });
  sessions.set(slug, pending);
  pending.catch(() => sessions.delete(slug));
  return pending;
};

/** Asks every firm's agent session, and finds the one firm that holds the conversation. */
export const findFirmAmong = async (slugs: readonly string[], sessionFor: (slug: string) => Promise<Session>, conversationId: string): Promise<FirmLookup> => {
  const answers = await Promise.allSettled(
    slugs.map(async (slug) => {
      const session = await sessionFor(slug);
      return { session, holds: await holdsConversation(session, conversationId) };
    }),
  );
  const holders = answers.flatMap((answer) => (answer.status === "fulfilled" && answer.value.holds ? [answer.value.session] : []));
  const [holder] = holders;
  if (holders.length > 1) return { kind: "ambiguous" };
  if (holder) return { kind: "found", firm: holder.slug, recordFlag: (flag) => recordFlag(holder, flag) };
  return { kind: answers.some((answer) => answer.status === "rejected") ? "lookup_failed" : "not_found" };
};

export const webhookDependencies = (bindings: Bindings): WebhookDependencies => ({
  signing: signingConfigurationFrom(bindings),
  findFirm: (conversationId) => findFirmAmong(firmSlugsFrom(bindings), (slug) => agentSession(bindings, slug), conversationId),
  // JSON lines. No entry holds a value from the body, a phone number, or a credential.
  log: (entry) => console.log(JSON.stringify(entry)),
});

export default {
  fetch: (request: Request, bindings: Bindings, context: ExecutionContext): Promise<Response> | Response => {
    if (new URL(request.url).pathname !== INTELLIGENCE_WEBHOOK_PATH) return app.fetch(request, bindings as PageBindings, context);
    return handleIntelligenceWebhook(request, webhookDependencies(bindings), (work) => context.waitUntil(work));
  },
};
