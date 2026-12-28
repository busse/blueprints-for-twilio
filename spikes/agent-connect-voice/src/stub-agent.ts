// Stands in for a model call. It always answers with the same text, split
// into word tokens the way a streaming model would return them.

export const STUB_AGENT_REPLY = "This is a fixed reply from the stub agent.";

/** Caller text that makes the stub agent pause between tokens, so a test can interrupt it mid-reply. */
export const SLOW_REPLY_TRIGGER = "please answer slowly";
export const SLOW_TOKEN_DELAY_MILLISECONDS = 200;

export const splitIntoTokens = (text: string): string[] => text.match(/\S+\s*/g) ?? [];

const pause = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function* streamStubAgentReply(callerText: string, abortSignal?: AbortSignal): AsyncGenerator<string> {
  const delayMilliseconds = callerText.includes(SLOW_REPLY_TRIGGER) ? SLOW_TOKEN_DELAY_MILLISECONDS : 0;
  for (const token of splitIntoTokens(STUB_AGENT_REPLY)) {
    if (abortSignal?.aborted) return;
    if (delayMilliseconds > 0) await pause(delayMilliseconds);
    yield token;
  }
}
