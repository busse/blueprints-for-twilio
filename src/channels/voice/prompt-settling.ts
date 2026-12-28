// Speech arrives in fragments. A caller who says "Next Saturday." and then,
// a moment later, "Anytime after 4pm." reaches the object as two complete
// prompts. Answering the first on its own asks a question the second was
// about to answer. This gate merges them:
//
// 1. Every complete prompt is noted as it arrives on the socket, before the
//    Agent Connect SDK hands it over (`heard`).
// 2. When the SDK hands a prompt over, the turn waits a short settle window
//    and merges any prompt that arrived meanwhile (`settle`). It waits again
//    after each merge, up to a few rounds.
// 3. While the turn runs, a newer prompt means the turn should stop before
//    it writes anything (`newerArrived`), and run again with the merged
//    text (`absorbNewer`). A turn that has written something is never
//    merged with what came after it.
// 4. The SDK queues prompts per conversation and hands each one over later.
//    A prompt that was merged into an earlier turn is skipped then (`take`).
//
// The wait is injected, so tests control time.

export type PromptGate = {
  /** A complete prompt arrived on the socket. */
  heard: (text: string) => void;
  /** The SDK handed a prompt over. "skip" means it was already merged into an earlier turn. */
  take: (text: string) => "skip" | "run";
  /** Waits the settle window, merging prompts that arrive inside it. Returns the merged text. */
  settle: (text: string) => Promise<string>;
  /** Whether a prompt arrived after the current turn's text was taken. */
  newerArrived: () => boolean;
  /** Merges every newer prompt into the text, and marks them to be skipped. */
  absorbNewer: (text: string) => string;
};

/** Merges at most this many prompts into one turn. */
export const MAX_MERGED_PROMPTS = 4;

export const createPromptGate = (options: { settleMs: number; wait: (milliseconds: number) => Promise<void> }): PromptGate => {
  const pending: string[] = [];
  const toSkip: string[] = [];
  let mergedInTurn = 1;

  const absorbNewer = (text: string): string => {
    const room = Math.max(0, MAX_MERGED_PROMPTS - mergedInTurn);
    const newer = pending.splice(0, room);
    mergedInTurn += newer.length;
    toSkip.push(...newer);
    return [text, ...newer].map((part) => part.trim()).filter(Boolean).join(" ");
  };

  return {
    heard: (text) => {
      pending.push(text);
    },
    take: (text) => {
      if (toSkip[0] === text) {
        toSkip.shift();
        return "skip";
      }
      const index = pending.indexOf(text);
      if (index !== -1) pending.splice(0, index + 1);
      mergedInTurn = 1;
      return "run";
    },
    settle: async (text) => {
      let merged = text;
      if (options.settleMs <= 0) return merged;
      for (let round = 0; round < MAX_MERGED_PROMPTS; round += 1) {
        await options.wait(options.settleMs);
        if (pending.length === 0 || mergedInTurn >= MAX_MERGED_PROMPTS) break;
        merged = absorbNewer(merged);
      }
      return merged;
    },
    newerArrived: () => pending.length > 0 && mergedInTurn < MAX_MERGED_PROMPTS,
    absorbNewer,
  };
};
