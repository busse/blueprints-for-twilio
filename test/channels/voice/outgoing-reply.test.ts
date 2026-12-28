// The voice channel's outgoing reply: tokens go to Twilio Conversation
// Relay as they're given, the last one is marked when the reply ends, and
// an interrupt drops the rest. The fake below plays the SDK's
// sendStreamingResponse: each token with last false, then an empty token
// with last true once the tokens run out, and nothing more after an abort.
import { describe, expect, it } from "vitest";

import { createOutgoingReply } from "../../../src/channels/voice/outgoing-reply";

type Frame = { token: string; last: boolean };

const fakeRelay = () => {
  const frames: Frame[] = [];
  let calls = 0;
  const stream = async (tokens: AsyncIterable<string>, signal: AbortSignal | undefined) => {
    calls += 1;
    let sent = false;
    for await (const token of tokens) {
      if (signal?.aborted) break;
      frames.push({ token, last: false });
      sent = true;
    }
    if (!signal?.aborted && sent) frames.push({ token: "", last: true });
  };
  return { frames, stream, calls: () => calls };
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the outgoing reply", () => {
  it("sends the first sentence before the rest of the reply exists, and marks the last token on end", async () => {
    const relay = fakeRelay();
    const reply = createOutgoingReply({ stream: relay.stream, signal: undefined, pacingMs: 0, sleep: async () => undefined });
    expect(reply.opened()).toBe(false);
    reply.send(["Sure, I can help."]);
    await tick();
    // Spoken while the turn is still running.
    expect(relay.frames).toEqual([{ token: "Sure, I can help.", last: false }]);
    reply.send([" Which day works for you?"]);
    await tick();
    await reply.end();
    expect(relay.frames).toEqual([
      { token: "Sure, I can help.", last: false },
      { token: " Which day works for you?", last: false },
      { token: "", last: true },
    ]);
    expect(relay.calls()).toBe(1);
  });

  it("carries a replacement after a cut in the same reply, after what was already said", async () => {
    const relay = fakeRelay();
    const reply = createOutgoingReply({ stream: relay.stream, signal: undefined, pacingMs: 0, sleep: async () => undefined });
    reply.send(["I can look at that with you."]);
    reply.send([" A person at Saltmarsh Adjusting needs to answer that. ", "Goodbye."]);
    await reply.end();
    expect(relay.frames.map((frame) => frame.token).join("")).toBe("I can look at that with you. A person at Saltmarsh Adjusting needs to answer that. Goodbye.");
    expect(relay.frames.at(-1)).toEqual({ token: "", last: true });
  });

  it("sends nothing, and never opens, when nothing was given", async () => {
    const relay = fakeRelay();
    const reply = createOutgoingReply({ stream: relay.stream, signal: undefined, pacingMs: 0, sleep: async () => undefined });
    await reply.end();
    expect(relay.calls()).toBe(0);
    expect(relay.frames).toEqual([]);
  });

  it("stops on an interrupt and drops what wasn't sent", async () => {
    const relay = fakeRelay();
    const controller = new AbortController();
    const reply = createOutgoingReply({ stream: relay.stream, signal: controller.signal, pacingMs: 0, sleep: async () => undefined });
    reply.send(["First sentence."]);
    await tick();
    controller.abort();
    reply.send([" Second sentence."]);
    await reply.end();
    expect(relay.frames).toEqual([{ token: "First sentence.", last: false }]);
  });

  it("reports a failed send when the reply ends", async () => {
    const reply = createOutgoingReply({
      stream: async () => {
        throw new Error("No active WebSocket connection");
      },
      signal: undefined,
      pacingMs: 0,
      sleep: async () => undefined,
    });
    reply.send(["Hello."]);
    await expect(reply.end()).rejects.toThrow("No active WebSocket connection");
  });
});
