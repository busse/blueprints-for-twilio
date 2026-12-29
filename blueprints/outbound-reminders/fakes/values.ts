// The fictional values the fake-backed Worker runs with, for make dev and
// the tests. None is a credential. The Supabase URL is this blueprint's own
// local stack, and its service role key is passed in by make dev and the
// tests from `supabase status`: it's the stack's fixed local default.

export const FAKE_ACCOUNT_SID = `AC${"0".repeat(32)}`;
export const BUSINESS_NUMBER = "+15555550107";
/** The line the calls ask people to call back, which isn't the number they come from. */
export const CALL_BACK_NUMBER = "+15555550108";
export const PUBLIC_HOST = "ottersby-tunnel.example.com";
export const SIGNING_KEY_ID = `webhooks_sharedkey_${"0".repeat(26)}`;
export const SIGNING_SECRET = "fake-signing-secret-for-the-local-path";
export const LOCAL_SUPABASE_URL = "http://127.0.0.1:54481";

/** The customers in supabase/seed.sql. */
export const CUSTOMERS = {
  becky: { name: "Becky Turner", phone: "+15555550174" },
  doug: { name: "Doug Palmer", phone: "+15555550175" },
  patty: { name: "Patty Duncan", phone: "+15555550176" },
  tara: { name: "Tara Bennett", phone: "+15555550177" },
} as const;

export const localBindings = (): Record<string, string> => ({
  TAC_ANALYTICS_DISABLED: "true",
  // On the fake-backed path the calls go to the fake Twilio, so they're on.
  OUTBOUND_CALLS_ENABLED: "true",
  TWILIO_ACCOUNT_SID: FAKE_ACCOUNT_SID,
  TWILIO_API_KEY: `SK${"0".repeat(32)}`,
  TWILIO_API_SECRET: "fake-api-secret-for-the-local-path",
  TWILIO_PHONE_NUMBER: BUSINESS_NUMBER,
  CALL_BACK_NUMBER,
  TWILIO_CONVERSATION_CONFIGURATION_ID: `conv_configuration_${"0".repeat(26)}`,
  TWILIO_WEBHOOK_SIGNING_KEY_ID: SIGNING_KEY_ID,
  TWILIO_WEBHOOK_SIGNING_SECRET: SIGNING_SECRET,
  TWILIO_VOICE_PUBLIC_DOMAIN: PUBLIC_HOST,
  SUPABASE_URL: LOCAL_SUPABASE_URL,
});
