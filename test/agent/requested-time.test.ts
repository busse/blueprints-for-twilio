// Which messages code accepts as asking for one exact time. The clock reads
// 10:00am on Monday, March 1, 2027 in New York.

import { describe, expect, it } from "vitest";

import { asksForTime, refusesPick } from "../../src/agent/requested-time";
import { formatWhen } from "../../src/agent/messages";

const ZONE = "America/New_York";
const NOW = new Date("2027-03-01T15:00:00.000Z");
const TUESDAY_NINE = "2027-03-02T14:00:00.000Z";
const TUESDAY_ONE = "2027-03-02T18:00:00.000Z";
/** Monday, March 8 at 9:00am, the visit that's booked. */
const CURRENT = "2027-03-08T14:00:00.000Z";
const asks = (message: string, startsAt = TUESDAY_NINE, current = CURRENT) => asksForTime(message, startsAt, current, ZONE, NOW);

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
    "Um, yeah, can we actually do Tuesday at nine instead?",
    "Can I get Tuesday at nine am?",
    "I'd like to move my inspection to this Tuesday at 9am",
    "Let's do Tuesday in the morning, at 9",
    "Book it for Tuesday at 9am",
    "Tuesday nine o'clock please",
    "Good afternoon, could you change my visit to Tuesday at 9am",
    "Can we switch to 9am Tuesday?",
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
    ["two times", "Tuesday at 9am, 10am"],
    ["two days", "Tuesday or Wednesday at 9am"],
    ["two days", "Tuesday, Wednesday at 9am"],
    ["another spoken hour", "Tuesday at ten"],
    ["a number with a time", "2, Tuesday at 9am"],
    ["the booked visit", "Can you move my inspection on Tuesday at 9am?"],
    ["the booked visit", "Can you move my inspection, Tuesday at 9am?"],
    ["the booked visit", "You put me on Tuesday at 9am"],
    ["the booked visit", "Could I change Tuesday at 9am"],
    ["the booked visit", "Could I change the Tuesday at 9am"],
    ["the booked visit", "switch my Tuesday at 9am"],
    ["the booked visit", "I need to reschedule Tuesday at 9am"],
    ["the booked visit", "Our visit, Tuesday at 9am"],
    ["the booked visit", "Can I get my Tuesday at 9am"],
    ["the booked visit", "I need to get to my appointment on Tuesday at 9am"],
    ["the booked visit", "You make it Tuesday at 9am"],
    ["a question about a visit", "Do you need me on Tuesday at 9am?"],
    ["a question about a visit", "Do I need to do Tuesday at 9am?"],
    ["a question about a visit", "Would you like me on Tuesday at 9am?"],
    ["a question about a visit", "Do we do Tuesday at 9am?"],
    ["a question about a visit", "Can I get to my appointment on Tuesday at 9am?"],
    ["a question about a visit", "Will you do my inspection on Tuesday at 9am?"],
    ["a range", "Tuesday 9-11am"],
    ["next week", "next Tuesday at 9am"],
    ["a question", "Is Tuesday at 9am open?"],
    ["words nobody listed", "My sister lands Tuesday at 9am"],
    ["a time that isn't one", "Tuesday at 9:75am"],
  ])("%s: %s", (_why, message) => expect(asks(message)).toBe(false));

  it("the booked visit's own weekday and time, unless the date says which", () => {
    const nextTuesday = "2027-03-09T14:00:00.000Z";
    expect(asks("Can you move it to Tuesday at 9am?", TUESDAY_NINE, nextTuesday)).toBe(false);
    expect(asks("Can you move it to Tuesday, March 2 at 9am?", TUESDAY_NINE, nextTuesday)).toBe(true);
    expect(asks("Can you move it to tomorrow at 9am?", TUESDAY_NINE, nextTuesday)).toBe(true);
    // The same weekday at another hour is a new time.
    expect(asks("Can you move it to Tuesday at 1pm?", TUESDAY_ONE, nextTuesday)).toBe(true);
  });

  it("a weekday more than six days ahead, or today's own weekday", () => {
    expect(asks("Tuesday at 9am", "2027-03-09T14:00:00.000Z")).toBe(false);
    expect(asks("Monday at 3pm", "2027-03-01T20:00:00.000Z")).toBe(false);
    expect(asks("today at 3pm", "2027-03-01T20:00:00.000Z")).toBe(true);
  });
});

describe("a pick the message turns down", () => {
  const WEDNESDAY_NINE = "2027-03-03T14:00:00.000Z";
  const THURSDAY_ONE = "2027-03-04T18:00:00.000Z";
  const shown = [TUESDAY_NINE, WEDNESDAY_NINE, THURSDAY_ONE].map((startsAt) => ({ startsAt }));
  const refuses = (message: string, startsAt = TUESDAY_NINE) => refusesPick(message, startsAt, shown, ZONE, NOW);

  it.each([
    "None of those work for me",
    "None of these, sorry",
    "Never mind, leave it where it is",
    "Nevermind",
    "No thanks, keep the original",
    "No, thank you.",
    "No",
    "None",
    "Nope, sorry",
    "Sorry, those don’t work for me",
    "No, I can't make any of those",
    "Not interested",
    "Leave my appointment alone",
    "Keep it as it is please",
    "Please don’t move it",
    "Neither one works",
  ])("says no: %s", (message) => expect(refuses(message)).toBe("no"));

  it.each([
    "None of those work, do you have Friday?",
    "I'm not interested in mornings, so the last one",
    "Never mind, the first one is fine",
    "No thanks to Thursday, 1 please",
  ])("isn't sure when it says no and something else: %s", (message) => expect(refuses(message)).toBe("unsure"));

  it.each(["the last one", "last one please", "2", "the second one please", "Option two", "Wednesday", "the Thursday one", "Wednesday at 9", "1pm works", "the one at one", "tomorrow at 1pm", "March 3 please", "the afternoon one", "Yeah, the third", "Thursday at one instead", "the ten one"])(
    "names another time than the first: %s",
    (message) => expect(refuses(message)).toBe("unsure"),
  );

  it.each(["1", "one", "the first one", "Tuesday", "9am", "tomorrow", "March 2", "the morning one", "the nine one", "Good afternoon, the first one please", "No, the first one please", "Um, yeah, Tuesday at nine"])(
    "allows the first: %s",
    (message) => expect(refuses(message)).toBeNull(),
  );

  it.each([
    ["no time at all", "Yes please"],
    ["no time at all", "Can we move the inspection?"],
    ["a number that may count people", "There will be 2 adults home"],
    ["a word nobody listed", "Not Wednesday"],
    ["a word nobody listed", "Whichever isn't Thursday"],
    ["a reason to move", "I can't keep my appointment"],
    ["a no to one time of several", "The second doesn't work"],
    ["a no about something else", "Can I keep the same adjuster and take the later one?"],
    ["a no about something else", "Please don't change the adjuster, but the last one is fine"],
    ["two numbers", "2, 3"],
    ["a range of days", "Monday to Thursday"],
  ])("leaves the choice to the model when it has %s: %s", (_why, message) => expect(refuses(message)).toBeNull());

  it("reads the last one as the last on the list", () => expect(refuses("The last one, please", THURSDAY_ONE)).toBeNull());

  it("allows the first time on a day that isn't number 1", () => {
    expect(refuses("the first Thursday one", THURSDAY_ONE)).toBeNull();
    expect(refuses("the first Thursday one", WEDNESDAY_NINE)).toBe("unsure");
  });
});
