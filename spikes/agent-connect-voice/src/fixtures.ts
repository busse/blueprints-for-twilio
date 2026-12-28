// Fake identifiers for the local spike. None of these refer to a real
// account, number, call, or resource. The Worker and the tests share them.

export const FAKE_ACCOUNT_SID = `AC${"0".repeat(32)}`;
export const FAKE_AUTH_TOKEN = "dummy-auth-token-for-local-spike";
export const FAKE_API_KEY = `SK${"0".repeat(32)}`;
export const FAKE_API_SECRET = "dummy-api-secret-for-local-spike";
export const FAKE_AGENT_PHONE_NUMBER = "+15555550100";
export const FAKE_CUSTOMER_PHONE_NUMBER = "+15555550123";
export const FAKE_CONVERSATION_CONFIGURATION_ID = `conv_configuration_${"0".repeat(26)}`;
export const FAKE_MEMORY_STORE_ID = `mem_store_${"0".repeat(26)}`;
export const FAKE_AGENT_PARTICIPANT_ID = "conv_participant_spikeagent00000000000000001";
export const FAKE_CUSTOMER_PARTICIPANT_ID = "conv_participant_spikecustomer000000000000001";
export const FAKE_VOICE_PUBLIC_DOMAIN = "localhost";

/** Builds a fake CallSid with a numeric suffix, for example CA000...0001. */
export const buildFakeCallSid = (index: number): string => `CA${String(index).padStart(32, "0")}`;

