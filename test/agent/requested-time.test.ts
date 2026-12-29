// Which messages code accepts as asking for one exact time. The clock reads
// 10:00am on Monday, March 1, 2027 in New York.

import { describe, expect, it } from "vitest";

import { asksForTime, choosesPlainly, saysNo } from "../../src/agent/requested-time";
import { formatWhen } from "../../src/agent/messages";
import { ASK_FIRST, BOOKED_VISIT, LISTED, LIST_SENT_AT, LIST_ZONE, PLAIN_CHOICES } from "./choice-messages";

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

describe("a message that only says no", () => {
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
  ])("is a no: %s", (message) => expect(saysNo(message)).toBe(true));

  it.each([
    "None of those work, do you have Friday?",
    "I'm not interested in mornings, so the last one",
    "Never mind, the first one is fine",
    "No thanks to Thursday, 1 please",
    "I can't keep my appointment",
    "Not the first one",
    "The first one, please",
    "Yes please",
  ])("isn't when it says anything else: %s", (message) => expect(saysNo(message)).toBe(false));
});

describe("a plain choice from the list", () => {
  const listed = LISTED.map((startsAt) => ({ startsAt }));
  const numbersChosen = (message: string) =>
    LISTED.flatMap((startsAt, index) => (choosesPlainly(message, startsAt, listed, BOOKED_VISIT, LIST_ZONE, new Date(LIST_SENT_AT)) ? [index + 1] : []));

  it.each(PLAIN_CHOICES)("%s is number %i, and no other", (message, number) => expect(numbersChosen(message)).toEqual([number]));

  it.each(ASK_FIRST)("isn't one: %s", (message) => expect(numbersChosen(message)).toEqual([]));

  it("stops being one with any word nobody listed, wherever it stands", () => {
    for (const [message] of PLAIN_CHOICES) {
      const words = message.split(" ");
      for (let at = 0; at <= words.length; at += 1) {
        expect(numbersChosen([...words.slice(0, at), "roofer", ...words.slice(at)].join(" ")), message).toEqual([]);
      }
    }
  });

  const shown = [TUESDAY_NINE, "2027-03-03T14:00:00.000Z", "2027-03-04T18:00:00.000Z"].map((startsAt) => ({ startsAt }));
  const chooses = (message: string, startsAt: string, current = CURRENT) => choosesPlainly(message, startsAt, shown, current, ZONE, NOW);

  it.each(["tomorrow", "March 2", "Um, yeah, Tuesday at nine", "Good afternoon, the first one please", "the first one on Tuesday"])("reads the day and the time: %s", (message) =>
    expect(chooses(message, TUESDAY_NINE)).toBe(true),
  );

  it("needs everything it names to fit the same time", () => {
    expect(chooses("the second one on Tuesday", TUESDAY_NINE)).toBe(false);
    expect(chooses("the second one on Tuesday", shown[1]!.startsAt)).toBe(false);
    expect(chooses("Wednesday at 10", shown[1]!.startsAt)).toBe(false);
    expect(chooses("the afternoon one", shown[2]!.startsAt)).toBe(true);
  });

  it("isn't one when it may mean the visit that's booked", () => {
    const nextTuesday = "2027-03-09T14:00:00.000Z";
    expect(chooses("Tuesday works", TUESDAY_NINE, nextTuesday)).toBe(false);
    expect(chooses("the Tuesday one", TUESDAY_NINE, nextTuesday)).toBe(true);
    expect(chooses("Tuesday, March 2", TUESDAY_NINE, nextTuesday)).toBe(true);
    expect(chooses("Tuesday works", TUESDAY_NINE)).toBe(true);
  });
});
