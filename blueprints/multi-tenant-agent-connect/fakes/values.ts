// Fictional values for the fake-backed local path and the tests. None of
// them is a credential. The account SID is AC plus 32 zeros, the signing
// secret is a made-up string, the agent passwords exist only in the local
// stack's seed (supabase/seed.sql), and every phone number is in the
// 555-0100 to 555-0199 range.

export const FAKE_ACCOUNT_SID = `AC${"0".repeat(32)}`;
export const FAKE_SIGNING_KEY_ID = `webhooks_sharedkey_${"0".repeat(26)}`;
export const FAKE_SIGNING_SECRET = "fake-signing-secret-for-the-local-path";
export const LOCAL_PUBLIC_HOST = "clinics-tunnel.example.com";
export const LOCAL_SUPABASE_URL = "http://127.0.0.1:54471";

export type FakeFirm = {
  slug: string;
  keySuffix: string;
  name: string;
  phoneNumber: string;
  configurationId: string;
  memoryStoreId: string;
  agentEmail: string;
  agentPassword: string;
  /** What this firm's Conversation Memory store holds, by client number. */
  memoryNotes: Readonly<Record<string, string>>;
};

export const JUNIPER_ROW: FakeFirm = {
  slug: "juniper-row",
  keySuffix: "JUNIPER_ROW",
  name: "Juniper Row Dental",
  phoneNumber: "+15555550101",
  configurationId: `conv_configuration_${"0".repeat(25)}a`,
  memoryStoreId: `mem_store_${"0".repeat(25)}a`,
  agentEmail: "assistant@juniper-row.example",
  agentPassword: "local-only-juniper-row-agent",
  memoryNotes: {
    "+15555550150": "Kate prefers morning appointments and uses the side entrance.",
    "+15555550121": "Brenda asked for a reminder the day before each visit.",
  },
};

export const ASHGROVE: FakeFirm = {
  slug: "ashgrove",
  keySuffix: "ASHGROVE",
  name: "Ashgrove Animal Clinic",
  phoneNumber: "+15555550102",
  configurationId: `conv_configuration_${"0".repeat(25)}b`,
  memoryStoreId: `mem_store_${"0".repeat(25)}b`,
  agentEmail: "assistant@ashgrove.example",
  agentPassword: "local-only-ashgrove-agent",
  memoryNotes: {
    "+15555550150": "Biscuit is nervous around other dogs, so Kate waits in the car.",
    "+15555550131": "Peter asked us to text, never call.",
  },
};

export const FAKE_FIRMS: readonly FakeFirm[] = [JUNIPER_ROW, ASHGROVE];

/** A client of both firms, with a different appointment and different notes at each. */
export const SHARED_CLIENT_NUMBER = "+15555550150";

/** The Worker's environment for the fake-backed path, apart from the Supabase anon key. */
export const localBindings = (): Record<string, string> => ({
  TAC_ANALYTICS_DISABLED: "true",
  TWILIO_ACCOUNT_SID: FAKE_ACCOUNT_SID,
  TWILIO_API_KEY: `SK${"0".repeat(32)}`,
  TWILIO_API_SECRET: "fake-api-secret-for-the-local-path",
  TWILIO_WEBHOOK_SIGNING_KEY_ID: FAKE_SIGNING_KEY_ID,
  TWILIO_WEBHOOK_SIGNING_SECRET: FAKE_SIGNING_SECRET,
  TWILIO_VOICE_PUBLIC_DOMAIN: LOCAL_PUBLIC_HOST,
  SUPABASE_URL: LOCAL_SUPABASE_URL,
  ...Object.fromEntries(
    FAKE_FIRMS.flatMap((firm) => [
      [`TWILIO_PHONE_NUMBER_${firm.keySuffix}`, firm.phoneNumber],
      [`TWILIO_CONVERSATION_CONFIGURATION_ID_${firm.keySuffix}`, firm.configurationId],
      [`AGENT_ACCOUNT_EMAIL_${firm.keySuffix}`, firm.agentEmail],
      [`AGENT_ACCOUNT_PASSWORD_${firm.keySuffix}`, firm.agentPassword],
    ]),
  ),
});
