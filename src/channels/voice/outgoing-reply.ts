// One reply on a call's socket, as Twilio Conversation Relay text tokens.
// The call session passes the SDK's sendStreamingResponse as `stream`. The
// reply opens on the first text it's given, takes more while the turn runs
// (the model's screened sentences, then any fixed reply that follows), and
// closes on end(). The SDK sends each token with `last: false`, then an
// empty token with `last: true` once the tokens run out, so the last token
// is marked when end() is called. An interrupt (the abort signal) stops the
// reply, and anything not yet sent is dropped.

export type OutgoingReply = {
  /** Queues tokens and opens the reply on the first call. Ignored after end(). */
  send: (tokens: readonly string[]) => void;
  /** Whether any token has been queued. */
  opened: () => boolean;
  /** Closes the reply and waits until the SDK has sent everything. Throws when sending failed. */
  end: () => Promise<void>;
};

export const createOutgoingReply = (options: {
  stream: (tokens: AsyncIterable<string>, signal: AbortSignal | undefined) => Promise<unknown>;
  signal: AbortSignal | undefined;
  /** A pause before each token. 0 in production. Tests raise it. */
  pacingMs: number;
  sleep: (milliseconds: number) => Promise<void>;
}): OutgoingReply => {
  const { signal } = options;
  const pending: string[] = [];
  let closed = false;
  let wake: (() => void) | null = null;
  let sending: Promise<void> | null = null;
  let failure: unknown = null;

  async function* tokens(): AsyncGenerator<string> {
    for (;;) {
      if (signal?.aborted) return;
      const next = pending.shift();
      if (next !== undefined) {
        if (options.pacingMs > 0) await options.sleep(options.pacingMs);
        if (signal?.aborted) return;
        yield next;
        continue;
      }
      if (closed) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      wake = null;
    }
  }

  const wakeUp = () => {
    const resume: (() => void) | null = wake;
    if (resume) resume();
  };

  return {
    send: (pieces) => {
      if (closed || pieces.length === 0) return;
      pending.push(...pieces);
      sending ??= options.stream(tokens(), signal).then(
        () => undefined,
        (error: unknown) => {
          failure = error ?? new Error("the reply could not be sent");
        },
      );
      wakeUp();
    },
    opened: () => sending !== null,
    end: async () => {
      closed = true;
      wakeUp();
      if (sending) await sending;
      if (failure) throw failure;
    },
  };
};
