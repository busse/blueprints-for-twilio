// Fictional values for the local path and the tests. None of them is a
// credential. The signing secret is a made-up string, the account
// passwords exist only in the local stack's seed (supabase/seed.sql), and
// every phone number is in the 555-0100 to 555-0199 range.

import type { AvailabilityWindow } from "../src/guidance";

export const FAKE_SIGNING_KEY_ID = `webhooks_sharedkey_${"0".repeat(26)}`;
export const FAKE_SIGNING_SECRET = "fake-signing-secret-for-the-local-path";
export const LOCAL_PUBLIC_HOST = "supervision-tunnel.example.com";
export const LOCAL_SUPABASE_URL = "http://127.0.0.1:54501";
export const LOCAL_WORKER_PORT = 8794;

export type FakeFirm = {
  slug: string;
  name: string;
  firmId: string;
  timeZone: string;
  agent: { email: string; password: string };
  supervisor: { email: string; password: string; name: string };
  policyholder: { name: string; phone: string };
  appointmentId: string;
  contractor: { name: string; phone: string };
};

export const QUARRYSTONE: FakeFirm = {
  slug: "quarrystone",
  name: "Quarrystone Adjusting",
  firmId: "c3000000-0000-4000-8000-000000000001",
  timeZone: "America/New_York",
  agent: { email: "assistant@quarrystone.example", password: "local-only-quarrystone-agent" },
  supervisor: { email: "hester.galloway@quarrystone.example", password: "local-only-quarrystone-supervisor", name: "Hester Galloway" },
  policyholder: { name: "Ilsabet Thackeray", phone: "+15555550142" },
  appointmentId: "c3000000-0000-4000-8000-0000000000e1",
  contractor: { name: "Fernwhistle Roofing", phone: "+15555550170" },
};

export const COBALT_FEN: FakeFirm = {
  slug: "cobalt-fen",
  name: "Cobalt Fen Claims",
  firmId: "d4000000-0000-4000-8000-000000000002",
  timeZone: "America/Chicago",
  agent: { email: "assistant@cobalt-fen.example", password: "local-only-cobalt-fen-agent" },
  supervisor: { email: "linnet.osric@cobalt-fen.example", password: "local-only-cobalt-fen-supervisor", name: "Linnet Osric" },
  policyholder: { name: "Tobiah Wrenshaw", phone: "+15555550143" },
  appointmentId: "d4000000-0000-4000-8000-0000000000e2",
  contractor: { name: "Heronsgate Roofing", phone: "+15555550171" },
};

export const FAKE_FIRMS: readonly FakeFirm[] = [QUARRYSTONE, COBALT_FEN];

export const firmBySlug = (slug: string): FakeFirm => {
  const firm = FAKE_FIRMS.find((candidate) => candidate.slug === slug);
  if (!firm) throw new Error(`Unknown firm "${slug}". Use ${FAKE_FIRMS.map((candidate) => candidate.slug).join(" or ")}.`);
  return firm;
};

/** Both contractors' windows, as the seed writes them: weekdays, 1pm to 5pm firm time. */
export const CONTRACTOR_WINDOWS: readonly AvailabilityWindow[] = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startsAt: "13:00", endsAt: "17:00" }));

/** The guidance a supervisor picks for the scenario: a kind from the fixed list and its typed parameters. */
export const CONTRACTOR_GUIDANCE = { kind: "contractor_availability", parameters: { appointment_kind: "inspection" } } as const;

/** The Worker's environment on the local path, apart from the anon key, which make dev reads from the stack. */
export const localBindings = (): Record<string, string> => ({
  FIRM_SLUGS: FAKE_FIRMS.map((firm) => firm.slug).join(","),
  SUPABASE_URL: LOCAL_SUPABASE_URL,
  TWILIO_WEBHOOK_SIGNING_KEY_ID: FAKE_SIGNING_KEY_ID,
  TWILIO_WEBHOOK_SIGNING_SECRET: FAKE_SIGNING_SECRET,
  PUBLIC_DOMAIN: LOCAL_PUBLIC_HOST,
  ...Object.fromEntries(
    FAKE_FIRMS.flatMap((firm) => {
      const suffix = firm.slug.toUpperCase().replace(/-/g, "_");
      return [
        [`AGENT_ACCOUNT_EMAIL_${suffix}`, firm.agent.email],
        [`AGENT_ACCOUNT_PASSWORD_${suffix}`, firm.agent.password],
      ];
    }),
  ),
});
