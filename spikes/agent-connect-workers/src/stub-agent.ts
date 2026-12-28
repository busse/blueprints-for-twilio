// Stands in for a model call. It always returns the same text.

export const STUB_AGENT_REPLY = "This is a fixed reply from the stub agent.";

export const runStubAgent = async (_inboundMessage: string): Promise<string> => STUB_AGENT_REPLY;
