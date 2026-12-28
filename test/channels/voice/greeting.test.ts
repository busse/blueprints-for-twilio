// The rule for opening a call's first reply with the firm's introduction,
// in code with no model call (src/channels/voice/greeting.ts).
import { describe, expect, it } from "vitest";

import { introduction } from "../../../src/agent/messages";
import {
  GREETING_FASTEST_MS_PER_CHARACTER,
  greetingShortestMs,
  introductionReason,
  promptDuringGreeting,
  WELCOME_GREETING_INTERRUPTIBLE,
  withIntroduction,
} from "../../../src/channels/voice/greeting";
import { SPOKEN } from "../../../src/channels/voice/spoken-replies";

const FIRM = "Harbor Ridge Adjusting";
const GREETING = SPOKEN.greeting(FIRM);

describe("the welcome greeting's interrupt setting", () => {
  it("lets nothing interrupt the greeting", () => {
    expect(WELCOME_GREETING_INTERRUPTIBLE).toBe("none");
  });
});

describe("whether a prompt came before the greeting could have finished", () => {
  const shortest = greetingShortestMs(GREETING, GREETING_FASTEST_MS_PER_CHARACTER);

  it("estimates the greeting at about 18 characters a second", () => {
    expect(shortest).toBe([...GREETING].length * 55);
    expect(shortest).toBeGreaterThan(7_000);
  });

  it("counts a prompt a second after the webhook as spoken over the greeting", () => {
    expect(promptDuringGreeting({ greeting: GREETING, answeredAtMs: 10_000, promptAtMs: 11_000, msPerCharacter: GREETING_FASTEST_MS_PER_CHARACTER })).toBe(true);
  });

  it("counts a prompt one millisecond short of the estimate as spoken over it, and one at the estimate as after it", () => {
    const at = (promptAtMs: number) => promptDuringGreeting({ greeting: GREETING, answeredAtMs: 0, promptAtMs, msPerCharacter: GREETING_FASTEST_MS_PER_CHARACTER });
    expect(at(shortest - 1)).toBe(true);
    expect(at(shortest)).toBe(false);
  });

  it("treats every greeting as finished at a rate of 0", () => {
    expect(promptDuringGreeting({ greeting: GREETING, answeredAtMs: 0, promptAtMs: 0, msPerCharacter: 0 })).toBe(false);
  });
});

describe("why the first reply opens with the introduction", () => {
  it("names a prompt during the greeting", () => {
    expect(introductionReason({ firstReplyOfCall: true, promptDuringGreeting: true })).toBe("prompt_during_greeting");
  });

  it("leaves the first reply alone when the caller heard the whole greeting", () => {
    expect(introductionReason({ firstReplyOfCall: true, promptDuringGreeting: false })).toBeNull();
  });

  it("never applies after the first reply", () => {
    expect(introductionReason({ firstReplyOfCall: false, promptDuringGreeting: true })).toBeNull();
  });
});

describe("opening a reply with the introduction", () => {
  it("uses the greeting's own words", () => {
    expect(GREETING).toContain(introduction(FIRM));
    expect(withIntroduction("I can confirm your inspection.", FIRM)).toBe(`${introduction(FIRM)} I can confirm your inspection.`);
  });

  it("is safe to apply twice, and stands alone on empty text", () => {
    const once = withIntroduction("Which would you like?", FIRM);
    expect(withIntroduction(once, FIRM)).toBe(once);
    expect(withIntroduction("", FIRM)).toBe(introduction(FIRM));
  });
});
