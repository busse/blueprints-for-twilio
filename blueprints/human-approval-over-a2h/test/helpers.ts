// Shared by the stack tests: sign-in as each fictional person, a clean
// slate between tests, a proposal filed by the assistant, and a passkey
// registered with a software authenticator through the Worker's own code.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { LOCAL, type LocalStack } from "../scripts/local";
import { beginRegistration, finishRegistration, signoffConfigOf } from "../src/signoff";
import { createSoftwareAuthenticator, type SoftwareAuthenticator } from "./software-authenticator";

export const ORIGIN = LOCAL.appOrigin;
export const RP_ID = "localhost";
const options = { auth: { persistSession: false, autoRefreshToken: false } };

export const stack: LocalStack = LOCAL.stack();
export const service = createClient(stack.apiUrl, stack.serviceRoleKey, options);
export const env = { SUPABASE_URL: stack.apiUrl, SUPABASE_ANON_KEY: stack.anonKey, PASSKEY_VERIFIER_KEY: LOCAL.verifierKey, APP_ORIGIN: ORIGIN };
export const config = signoffConfigOf(env);

export type Person = { client: SupabaseClient; userId: string; accessToken: string; email: string; displayName: string };

export const signIn = async (credentials: { email: string; password: string }): Promise<Person> => {
  const client = createClient(stack.apiUrl, stack.anonKey, options);
  const { data, error } = await client.auth.signInWithPassword(credentials);
  if (error || !data.session) throw new Error(`sign-in failed for ${credentials.email}`);
  const authed = createClient(stack.apiUrl, stack.anonKey, { ...options, global: { headers: { Authorization: `Bearer ${data.session.access_token}` } } });
  return { client: authed, userId: data.user.id, accessToken: data.session.access_token, email: credentials.email, displayName: credentials.email };
};

/** Another client on the same session, as a second concurrent request would have. */
export const sameSession = (person: Person): SupabaseClient =>
  createClient(stack.apiUrl, stack.anonKey, { ...options, global: { headers: { Authorization: `Bearer ${person.accessToken}` } } });

/** Removes every proposal, challenge, passkey, extra visit, and audit row, and puts both seeded visits on Wednesday of next week, whatever a person did before the tests ran. */
export const cleanSlate = async (): Promise<void> => {
  for (const table of ["passkey_challenges", "proposals", "audit_log"] as const) {
    const { error } = await service.from(table).delete().not("business_id", "is", null);
    if (error) throw new Error(`${table} could not be cleared: ${error.message}`);
  }
  await service.from("passkey_credentials").delete().not("id", "is", null);
  await service.from("visits").delete().not("id", "in", `(${LOCAL.visit},${LOCAL.brackenfordVisit})`);
  const day = new Date();
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7) + 9);
  day.setUTCHours(16, 0, 0, 0);
  const wednesday = { starts_at: day.toISOString(), ends_at: new Date(day.getTime() + 3_600_000).toISOString(), status: "scheduled" };
  const { error } = await service.from("visits").update(wednesday).in("id", [LOCAL.visit, LOCAL.brackenfordVisit]);
  if (error) throw new Error(`the visits could not be put back: ${error.message}`);
};

/** The coming Saturday at 10:00am in New York, one hour long. */
export const saturdaySlot = (weeksAhead = 1): { starts: string; ends: string } => {
  const now = new Date();
  const daysToSaturday = ((6 - now.getUTCDay() + 7) % 7) + 7 * (weeksAhead - 1) + 7;
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysToSaturday, 15));
  return { starts: day.toISOString(), ends: new Date(day.getTime() + 3_600_000).toISOString() };
};

/** A second visit for the seeded customer, so two proposals can wait at once. */
export const extraVisit = async (business = LOCAL.quillfeather, customer = "0a000000-0000-4000-8000-000000000c01"): Promise<string> => {
  const starts = new Date(Date.now() + 10 * 86_400_000);
  const { data, error } = await service
    .from("visits")
    .insert({ business_id: business, customer_id: customer, service: "a flue check", starts_at: starts.toISOString(), ends_at: new Date(starts.getTime() + 3_600_000).toISOString() })
    .select("id")
    .single();
  if (error) throw new Error(`visit could not be added: ${error.message}`);
  return data.id as string;
};

/** Files a proposal to move a visit to a Saturday, as the given caller (the assistant by default). */
export const fileProposal = async (filer: Person, visit: string = LOCAL.visit, weeksAhead = 1): Promise<string> => {
  const slot = saturdaySlot(weeksAhead);
  const { data, error } = await filer.client.rpc("proposal_create", {
    p_visit: visit,
    p_starts: slot.starts,
    p_ends: slot.ends,
    p_recommendation: "approve",
    p_evidence: { customer_words: "Could you come Saturday at 10am instead?" },
  });
  if (error) throw new Error(`proposal_create failed: ${error.message}`);
  return data as string;
};

/** Registers a software passkey for the person in a business, through the Worker's registration code. */
export const registerPasskey = async (person: Person, business: string = LOCAL.quillfeather, seed = 1): Promise<SoftwareAuthenticator> => {
  const authenticator = await createSoftwareAuthenticator(seed);
  const caller = { userId: person.userId, businessId: business };
  const begun = await beginRegistration(person.client, config, { ...caller, userName: person.email, displayName: person.displayName });
  if (!begun.ok) throw new Error(`registration did not start: ${JSON.stringify(begun.problem)}`);
  const response = await authenticator.register({ challenge: begun.value.challenge, origin: ORIGIN, rpId: RP_ID });
  const finished = await finishRegistration(person.client, config, caller, { challengeId: begun.value.challengeId, nonce: begun.value.nonce, label: `Passkey ${seed}`, response });
  if (!finished.ok) throw new Error(`registration did not finish: ${JSON.stringify(finished.problem)}`);
  return authenticator;
};

export const proposalRow = async (id: string) => {
  const { data } = await service.from("proposals").select("*").eq("id", id).single();
  return data as Record<string, unknown> & { status: string; decided_credential_id: string | null; decided_assertion: Record<string, unknown> | null };
};

export const visitStart = async (id: string = LOCAL.visit): Promise<number> => {
  const { data } = await service.from("visits").select("starts_at").eq("id", id).single();
  return Date.parse((data as { starts_at: string }).starts_at);
};
