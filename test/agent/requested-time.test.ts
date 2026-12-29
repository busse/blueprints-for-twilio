// Which messages code accepts as asking for one exact time. The clock reads
// 10:00am on Monday, March 1, 2027 in New York.

import { describe, expect, it } from "vitest";

import { asksForTime } from "../../src/agent/requested-time";
import { formatWhen } from "../../src/agent/messages";

const ZONE = "America/New_York";
const NOW = new Date("2027-03-01T15:00:00.000Z");
const TUESDAY_NINE = "2027-03-02T14:00:00.000Z";
const TUESDAY_ONE = "2027-03-02T18:00:00.000Z";
const asks = (message: string, startsAt = TUESDAY_NINE) => asksForTime(message, startsAt, ZONE, NOW);

describe("a message that asks for Tuesday at 9:00am", () => {
  it.each([
    "Can you move it to Tuesday at 9am?",
    "Tuesday at 9",
    "9:00 a.m. on Tuesday, please",
    "Could we do tomorrow at 9 o'clock?",
    "I’d like March 2nd at 9am",
    "How about Tuesday, March 2 at 9:00am?",
    "Please reschedule my inspection for Tuesday morning at 9",
    "Tuesday at 9am works for me",
  ])("is accepted: %s", (message) => expect(asks(message)).toBe(true));

  it.each(["Tuesday at 1", "tomorrow at 1pm", "Tuesday afternoon at 1:00", "Tuesday at 13:00"])("reads an afternoon time: %s", (message) => {
    expect(asks(message, TUESDAY_ONE)).toBe(true);
    expect(asks(message)).toBe(false);
  });

  it("reads the text the assistant itself writes for a time", () => expect(asks(formatWhen(TUESDAY_NINE, ZONE))).toBe(true));
});

describe("a message code doesn't accept", () => {
  it.each([
    ["no day", "9am please"],
    ["no clock time", "Tuesday morning please"],
    ["a number alone", "1"],
    ["nothing named", "Can we move the inspection?"],
    ["another day", "Wednesday at 9am"],
    ["another date", "Tuesday, March 9 at 9am"],
    ["a day and date that disagree", "Wednesday, March 2 at 9am"],
    ["another hour", "Tuesday at 10am"],
    ["the evening", "Tuesday at 9pm"],
    ["the wrong part of the day", "Tuesday afternoon at 9"],
    ["a refusal", "Tuesday at 9am doesn't work"],
    ["a refusal", "Not Tuesday at 9am"],
    ["a refusal", "I can't do Tuesday at 9am"],
    ["a move away from it", "Move it from Tuesday at 9am"],
    ["a limit", "Any time before Tuesday at 9am"],
    ["two times", "Tuesday at 9am or 10am"],
    ["two days", "Tuesday or Wednesday at 9am"],
    ["a range", "Tuesday 9-11am"],
    ["next week", "next Tuesday at 9am"],
    ["a question", "Is Tuesday at 9am open?"],
    ["words nobody listed", "My sister lands Tuesday at 9am"],
    ["a time that isn't one", "Tuesday at 9:75am"],
  ])("%s: %s", (_why, message) => expect(asks(message)).toBe(false));

  it("a weekday more than six days ahead, or today's own weekday", () => {
    expect(asks("Tuesday at 9am", "2027-03-09T14:00:00.000Z")).toBe(false);
    expect(asks("Monday at 3pm", "2027-03-01T20:00:00.000Z")).toBe(false);
    expect(asks("today at 3pm", "2027-03-01T20:00:00.000Z")).toBe(true);
  });
});
