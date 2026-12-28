// What the caller heard (src/channels/voice/playback.ts): the playback
// estimates, the part of a cut-off reply to say again, and one answer heard
// twice.
import { describe, expect, it } from "vitest";

import { answerKey, heardInFull, queueSpeech, SAME_ANSWER_WINDOW_MS, sameAnswer, silenceDelayMs, silentPlayback, unheardRest } from "../../../src/channels/voice/playback";

const VISIT_QUESTION = "Thank you. I'm calling to remind you about your inspection on Wednesday, December 16th at 10 AM with Corin. Does that time still work for you?";

describe("the playback estimate", () => {
  it("queues each line behind what's still playing, at both rates", () => {
    const rates = { fastestMsPerCharacter: 50, slowestMsPerCharacter: 80 };
    const first = queueSpeech(silentPlayback(0), "x".repeat(100), 0, rates);
    expect(first).toEqual({ shortestEndMs: 5_000, longestEndMs: 8_000 });
    const second = queueSpeech(first, "x".repeat(10), 1_000, rates);
    expect(second).toEqual({ shortestEndMs: 5_500, longestEndMs: 8_800 });
    // Once everything has played, a new line starts from now.
    expect(queueSpeech(second, "x".repeat(10), 20_000, rates)).toEqual({ shortestEndMs: 20_500, longestEndMs: 20_800 });
  });

  it("starts the silence check once the slowest estimate has passed", () => {
    expect(silenceDelayMs({ shortestEndMs: 5_000, longestEndMs: 8_000 }, 1_000, 20_000)).toBe(27_000);
    expect(silenceDelayMs({ shortestEndMs: 5_000, longestEndMs: 8_000 }, 9_000, 20_000)).toBe(20_000);
  });
});

describe("a reply cut off by an interrupt", () => {
  it("says again from the first sentence the caller didn't hear in full", () => {
    // The words Conversation Relay reported on the first real reminder call, with its missing space.
    expect(unheardRest(VISIT_QUESTION, "Thank you.I")).toBe(VISIT_QUESTION.replace("Thank you. ", ""));
    expect(unheardRest(VISIT_QUESTION, "Thank you. I'm calling to remind you about your inspection on Wednesday")).toBe(VISIT_QUESTION.replace("Thank you. ", ""));
    expect(unheardRest("Are you still there? Is this Avery Lindqvist?", "Are you still there? Is this")).toBe("Is this Avery Lindqvist?");
  });

  it("counts a reply heard when at most its last word was lost, and says nothing again", () => {
    expect(heardInFull(VISIT_QUESTION, VISIT_QUESTION)).toBe(true);
    expect(heardInFull(VISIT_QUESTION, VISIT_QUESTION.replace(" you?", ""))).toBe(true);
    expect(unheardRest(VISIT_QUESTION, VISIT_QUESTION.replace(" you?", ""))).toBeNull();
    expect(heardInFull(VISIT_QUESTION, "Thank you.")).toBe(false);
  });

  it("says the whole reply again when the heard words aren't its start", () => {
    expect(unheardRest("One moment. Your inspection is confirmed.", "Something else")).toBe("One moment. Your inspection is confirmed.");
  });
});

describe("one answer heard twice", () => {
  const previous = { key: answerKey("Yes."), atMs: 10_000 };

  it("is the same words, inside the window, with nothing new heard in between", () => {
    expect(sameAnswer({ previous, text: "yes", atMs: 11_000, heardSincePrevious: false })).toBe(true);
    expect(sameAnswer({ previous, text: "Yes.", atMs: 10_000 + SAME_ANSWER_WINDOW_MS, heardSincePrevious: false })).toBe(true);
  });

  it("is a new answer after the window, after a question the caller heard, or in other words", () => {
    expect(sameAnswer({ previous, text: "Yes.", atMs: 10_001 + SAME_ANSWER_WINDOW_MS, heardSincePrevious: false })).toBe(false);
    expect(sameAnswer({ previous, text: "Yes.", atMs: 11_000, heardSincePrevious: true })).toBe(false);
    expect(sameAnswer({ previous, text: "Yes, that works.", atMs: 11_000, heardSincePrevious: false })).toBe(false);
    expect(sameAnswer({ previous: null, text: "Yes.", atMs: 11_000, heardSincePrevious: false })).toBe(false);
  });
});
