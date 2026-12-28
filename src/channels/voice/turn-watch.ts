// Two clocks on every voice turn, so a caller is never left in silence for
// long:
//
// 1. The holding line. When the turn hasn't said anything (no sentence of
//    the model's reply and no acknowledgement) within firstSentenceBudgetMs,
//    the call says one short holding line. Once per turn, and the turn goes
//    on.
// 2. The hard limit. When the turn hasn't finished within hardLimitMs, the
//    call stops waiting for it. The caller hears the fixed handoff reply,
//    and a handoff is recorded. The core is told to stop before any write.
//
// Time comes from an injected scheduler, so tests run both on a fake clock.

/** Schedules a callback and returns a function that cancels it. */
export type Scheduler = { after: (milliseconds: number, callback: () => void) => () => void };

export const realScheduler: Scheduler = {
  after: (milliseconds, callback) => {
    const timer = setTimeout(callback, milliseconds);
    return () => clearTimeout(timer);
  },
};

export type TurnWatch = {
  /** Something was said this turn. The holding line is no longer needed. */
  spoke: () => void;
  /** The turn finished. Both clocks stop. */
  finish: () => void;
  /** Whether the hard limit passed before the turn finished. */
  expired: () => boolean;
  /** Resolves when the hard limit passes. Never resolves for a turn that finished first. */
  hardLimit: Promise<void>;
};

export const watchTurn = (options: {
  firstSentenceBudgetMs: number;
  hardLimitMs: number;
  scheduler: Scheduler;
  /** Says the holding line. Called at most once. */
  onHold: () => void;
}): TurnWatch => {
  let spoken = false;
  let finished = false;
  let expired = false;
  let resolveHardLimit: () => void = () => undefined;
  const hardLimit = new Promise<void>((resolve) => {
    resolveHardLimit = resolve;
  });
  const cancelHold = options.scheduler.after(options.firstSentenceBudgetMs, () => {
    if (spoken || finished) return;
    spoken = true;
    options.onHold();
  });
  const cancelHardLimit = options.scheduler.after(options.hardLimitMs, () => {
    if (finished) return;
    expired = true;
    cancelHold();
    resolveHardLimit();
  });
  return {
    spoke: () => {
      spoken = true;
      cancelHold();
    },
    finish: () => {
      finished = true;
      cancelHold();
      cancelHardLimit();
    },
    expired: () => expired,
    hardLimit,
  };
};
