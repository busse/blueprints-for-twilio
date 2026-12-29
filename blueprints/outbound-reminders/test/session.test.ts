// The start and the end of a reminder call, on a fake clock (phone.ts): what
// the call does when someone talks over a line, when nobody talks at all,
// and when they ask for no more calls at an awkward moment. No network and
// no stack.
import { afterEach, describe, expect, it, vi } from "vitest";

import { timeToSay } from "../src/heard";
import { createWorker } from "../src/worker";
import { answerPhone, OPEN_TIMES } from "./phone";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Phone = Awaited<ReturnType<typeof answerPhone>>;

const WHO = "This is Ottersby Boiler Service's automated assistant. Is this Becky Turner?";
const VISIT = "I'm calling to remind you about your annual boiler service on Wednesday, December 16 at 10:00am with Rick Dawson. Does that time still work for you?";
const LIST = "Rick Dawson has three open times. The first option is Thursday, December 17 at 9:00am. The second option is Thursday, December 17 at 1:00pm. The third option is Friday, December 18 at 9:00am. Which one works for you?";
const NO_MORE_CALLS = /^I've noted that, and .+ won't call you again\./;
/**
 * The wait is five seconds after the slowest likely voice would finish. The
 * voice here is faster, so the quiet after the longest line is a little more.
 */
const A_FEW_SECONDS = 9_000;

const confirmName = async (phone: Phone) => {
  await phone.hear();
  await phone.say("Yes, this is Becky.");
  expect(phone.lastLine()).toBe(`Thank you. ${VISIT}`);
};
const askToMove = async (phone: Phone) => {
  await confirmName(phone);
  await phone.hear();
  await phone.say("No, can we move it?");
  expect(phone.lastLine()).toBe(LIST);
};
const expectPoliteEnd = async (phone: Phone) => {
  await phone.wait(60_000);
  expect(phone.hasEnded()).toBe(true);
  expect(phone.lastLine()).toMatch(/Goodbye\.$|goodbye\.$/);
  // The line closes after the goodbye, not over it.
  expect(phone.endCutALine()).toBe(false);
};

describe("the opening", () => {
  it.each(["Hello?", "Who's this?", "Hi, hello?"])("goes on to its question when %j is said over it", async (words) => {
    const phone = await answerPhone();
    await phone.wait(1_000);
    await phone.say(words);
    await phone.hear();
    expect(phone.transcript()).toContain("about a visit. Is this Becky Turner?");
    await phone.say("Yes.");
    expect(phone.lastLine()).toBe(`Thank you. ${VISIT}`);
    expect(phone.longestSilence()).toBeLessThan(A_FEW_SECONDS);
  });

  it("answers a Hello? said as it ends", async () => {
    const phone = await answerPhone();
    await phone.wait(9_000);
    await phone.say("Hello?");
    await phone.wait(4_000);
    expect(phone.lastLine()).toBe(WHO);
  });

  it.each(["Yeah.", "Yes.", "Yes, speaking.", "No."])("doesn't take %j as an answer before it says the name", async (words) => {
    const phone = await answerPhone();
    await phone.wait(1_200);
    await phone.say(words);
    await phone.hear();
    expect(phone.did("reminder_visit")).toBe(0);
    expect(phone.outcomes()).toEqual([]);
    await phone.say("Yes.");
    expect(phone.lastLine()).toBe(`Thank you. ${VISIT}`);
  });

  it.each(["Hello, this is Becky.", "Yes, this is Becky Turner.", "Hi, this is Becky. I'm out right now."])("doesn't read the visit to %j before it has asked for them, since it may be a voicemail greeting", async (words) => {
    const phone = await answerPhone();
    await phone.wait(300);
    await phone.say(words);
    await expectPoliteEnd(phone);
    expect(phone.did("reminder_visit")).toBe(0);
  });

  it("leaves the voicemail line when a greeting asks for a message", async () => {
    const phone = await answerPhone();
    await phone.wait(300);
    await phone.say("Hi, this is Becky. I can't come to the phone right now, so please leave a message after the tone.");
    expect(phone.lastLine()).toMatch(/^Hello, this is the automated scheduling assistant for Ottersby Boiler Service, with a message/);
    expect(phone.outcomes()).toEqual(["voicemail"]);
    await expectPoliteEnd(phone);
  });

  it("asks again when they didn't hear, and never takes them for someone else", async () => {
    const phone = await answerPhone();
    await phone.hear();
    for (const words of ["Sorry, what?", "What? I can't hear you"]) {
      await phone.say(words);
      expect(phone.lastLine()).toBe(WHO);
      await phone.hear();
    }
    await phone.say("Yes.");
    expect(phone.lastLine()).toBe(`Thank you. ${VISIT}`);
    const lost = await answerPhone();
    await lost.hear();
    for (let times = 0; times < 5; times += 1) await lost.say("What?");
    expect(lost.lastLine()).toMatch(/^Sorry, I couldn't tell who I'm speaking with\./);
    await expectPoliteEnd(lost);
  });

  it("doesn't take a yes that cut the question off, and stops asking in the end", async () => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.wait(2_000);
    await phone.say("Who's this?");
    expect(phone.lastLine()).toBe(WHO);
    for (let times = 0; times < 5; times += 1) {
      await phone.hear(times === 0 ? "This is Ottersby" : "Please say");
      await phone.say("Yes.");
      expect(phone.lastLine()).toBe("Please say yes or no. Is this Becky Turner?");
    }
    expect(phone.did("reminder_visit")).toBe(0);
    await phone.hear("Please say");
    await phone.say("Yes.");
    expect(phone.lastLine()).toMatch(/^Sorry, I couldn't tell/);
    expect(phone.did("reminder_visit")).toBe(0);
    await expectPoliteEnd(phone);
  });

  it.each(["Mm-hmm.", "Uh-huh."])("takes %j as a yes to the question", async (words) => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say(words);
    expect(phone.lastLine()).toBe(`Thank you. ${VISIT}`);
  });
});

describe("whose call it is", () => {
  it("says nothing when the reminder is for another number", async () => {
    await expect(answerPhone({ reminderPhone: "+15555550199" })).rejects.toThrow(/Sorry, this call cannot continue right now\. Goodbye\./);
  });

  it("closes a socket that belongs to another call", async () => {
    const phone = await answerPhone({ setupCallSid: `CA${"b".repeat(32)}` });
    await phone.wait(100);
    expect(phone.hasClosed()).toBe(true);
    const own = await answerPhone();
    await own.wait(100);
    expect(own.hasClosed()).toBe(false);
  });
});

describe("a yes at any speaking rate", () => {
  /** Answers yes after each line has been said in full, until the call ends. */
  const yesToAll = async (phone: Phone, words = "Yes.") => {
    for (let times = 0; times < 6 && !/[Gg]oodbye\.$/.test(phone.lastLine()); times += 1) {
      await phone.hear();
      await phone.say(words);
    }
  };

  it.each([40, 45, 50, 55, 58, 65, 75, 90])("confirms the visit, and books a time read back, at %i milliseconds a character", async (voice) => {
    const phone = await answerPhone({ voice });
    await yesToAll(phone);
    expect(phone.did("appointment_confirm")).toBe(1);
    await expectPoliteEnd(phone);
    const moving = await answerPhone({ voice });
    while (!moving.lastLine().endsWith("Does that time still work for you?")) {
      await moving.hear();
      await moving.say("Yes, this is Becky.");
    }
    await moving.hear();
    await moving.say("No, can we move it?");
    await moving.hear("has three");
    await moving.say("The first.");
    await yesToAll(moving);
    expect(moving.did("appointment_reschedule")).toBe(1);
    // A yes in good time is refused at most once.
    expect(moving.transcript().match(/Should I book it\?/g)?.length).toBeLessThanOrEqual(2);
  });

  it("asks for a yes or no after early yeses with late reports, and takes the one that answers it", async () => {
    const phone = await answerPhone({ voice: 50 });
    await phone.hear();
    await phone.say("Yes, this is Becky.");
    for (let times = 0; times < 2; times += 1) {
      await phone.wait(1_500);
      await phone.sayWithLateReport("Yes.", "I'm calling to");
      expect(phone.lastLine()).toBe(VISIT);
    }
    await yesToAll(phone);
    expect(phone.did("appointment_confirm")).toBe(1);
    expect(phone.transcript()).not.toContain("trouble understanding");
  });

  it("asks for a yes or no before it gives up on early yeses, and changes nothing", async () => {
    const phone = await answerPhone();
    await confirmName(phone);
    for (let times = 0; times < 6; times += 1) {
      await phone.wait(900);
      expect(phone.lastLine()).toMatch(times > 2 ? /^Please say yes or no\. Should I keep/ : /Does that time still work for you\?$/);
      await phone.say("Yes.");
    }
    expect(phone.lastLine()).toMatch(/^Sorry, I'm having trouble understanding\./);
    expect(phone.did("appointment_confirm")).toBe(0);
    await expectPoliteEnd(phone);
  });
});

describe("the open times", () => {
  it("keeps reading them to someone who says mm-hmm", async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    for (const words of ["Mm-hmm.", "Uh-huh.", "Okay.", "Uh-huh."]) {
      await phone.wait(2_500);
      await phone.say(words);
      expect(phone.lastLine()).toBe(LIST);
    }
    await phone.hear();
    // Once cut off, and once in full.
    const lists = phone.transcript().split("\n").filter((line) => line.includes("Rick Dawson has"));
    expect(lists).toHaveLength(2);
    expect(lists[1]).toContain(LIST);
    await phone.say("The second one.");
    expect(phone.did("appointment_reschedule")).toBe(1);
  });

  it("gives a moment to someone who asks for one, and doesn't count it", async () => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say("One second.");
    expect(phone.lastLine()).toBe("Of course. Take your time.");
    await phone.wait(10_000);
    expect(phone.lastLine()).toBe("Of course. Take your time.");
    await phone.say("Sorry, hi, yes this is Becky.");
    expect(phone.lastLine()).toBe(`Thank you. ${VISIT}`);
  });

  it("doesn't end the call on someone who asks for a moment many times", async () => {
    const phone = await answerPhone();
    await phone.hear();
    for (let times = 0; times < 8; times += 1) {
      await phone.say("Hold on.");
      expect(phone.lastLine()).toBe("Of course. Take your time.");
      await phone.wait(5_000);
    }
    await phone.say("Yes, this is Becky.");
    expect(phone.lastLine()).toBe(`Thank you. ${VISIT}`);
    await phone.hear();
    for (let times = 0; times < 8; times += 1) {
      await phone.say("Hold on.");
      expect(phone.lastLine()).toBe("Of course. Take your time.");
      await phone.wait(5_000);
    }
    expect(phone.hasEnded()).toBe(false);
  });

  it("asks again after a moment that lasts too long", async () => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say("Hang on, let me get her.");
    await phone.wait(20_000);
    expect(phone.lastLine()).toBe(WHO);
  });
});

describe("a silent line", () => {
  it("asks who it is twice, then says goodbye and names no visit", async () => {
    const phone = await answerPhone();
    await expectPoliteEnd(phone);
    expect(phone.transcript().split(WHO)).toHaveLength(3);
    expect(phone.lastLine()).toBe("Sorry, I can't hear anyone. If this is Becky Turner, please call Ottersby Boiler Service at 5 5 5, 5 5 5, 0 1 0 8. Goodbye.");
    expect(phone.outcomes()).toEqual(["unconfirmed"]);
    expect(phone.did("reminder_visit")).toBe(0);
    expect(phone.longestSilence()).toBeLessThan(A_FEW_SECONDS);
  });

  it.each([
    ["the visit question", confirmName, VISIT],
    ["the open times", askToMove, LIST],
    ["a time read back", async (phone: Phone) => { await askToMove(phone); await phone.hear(); await phone.say("The first."); }, "That's Thursday, December 17 at 9:00am. Should I book it?"],
  ] as const)("asks %s again twice, then says goodbye and changes nothing", async (_name, start, question) => {
    const phone = await answerPhone();
    await start(phone);
    await phone.hear();
    await phone.wait(9_000);
    expect(phone.lastLine()).toBe(`Are you still there? ${question}`);
    await phone.wait(60_000);
    await expectPoliteEnd(phone);
    expect(phone.lastLine()).toMatch(/^I can't hear you, so I'll let you go\. .+ stays on Wednesday, December 16 at 10:00am\. Goodbye\.$/);
    expect(phone.longestSilence()).toBeLessThan(A_FEW_SECONDS);
    expect(phone.did("appointment_confirm") + phone.did("appointment_reschedule")).toBe(0);
  });

  it("doesn't take a yes to Are you still there? as a yes to the visit or a time", async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    await phone.hear();
    await phone.say("The first.");
    await phone.hear();
    await phone.wait(6_500);
    await phone.hear("Are you still there?");
    await phone.say("Yes.");
    expect(phone.lastLine()).toBe("That's Thursday, December 17 at 9:00am. Should I book it?");
    expect(phone.did("appointment_reschedule")).toBe(0);
    await phone.hear();
    await phone.say("Yes.");
    expect(phone.did("appointment_reschedule")).toBe(1);
  });

  it("still takes a choice from the list after a silence", async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    await phone.hear();
    await phone.wait(9_000);
    await phone.say("The second one.");
    // The list was being said again, so the time is read back first.
    expect(phone.lastLine()).toBe("That's Thursday, December 17 at 1:00pm. Should I book it?");
    await phone.hear();
    await phone.say("Yes.");
    expect(phone.asked.at(-1)).toMatchObject({ name: "appointment_reschedule", parameters: { p_starts_at: "2026-12-17T19:00:00Z" } });
  });

  it("speaks again when a sound stops a line and no words follow", async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    await phone.hear("has three");
    phone.send({ type: "interrupt", utteranceUntilInterrupt: "Rick Dawson has three", durationUntilInterruptMs: 900 });
    await phone.wait(6_000);
    expect(phone.lastLine()).toBe(`Are you still there? ${LIST}`);
  });

  it("doesn't talk over someone who is still talking", async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    await phone.hear();
    for (let seconds = 0; seconds < 15; seconds += 3) {
      phone.send({ type: "prompt", voicePrompt: "Well, let me think, on Thursday I", lang: "en-US", last: false });
      await phone.wait(3_000);
    }
    expect(phone.lastLine()).toBe(LIST);
  });

  it("answers a Hello? in the middle of the call with its question", async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    await phone.hear();
    await phone.say("Hello?");
    expect(phone.lastLine()).toBe(LIST);
  });

  it("says who is calling once when asked in the middle of the call", async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    await phone.hear();
    await phone.say("Who's this?");
    expect(phone.lastLine()).toBe(`This is Ottersby Boiler Service's automated assistant. ${LIST}`);
    await phone.hear();
    await phone.wait(9_000);
    expect(phone.lastLine()).toBe(`Are you still there? ${LIST}`);
  });

  it("answers a Hello? while the database is slow, then goes on", async () => {
    const phone = await answerPhone({ slow: { open_times: 9_000 } });
    await confirmName(phone);
    await phone.hear();
    await phone.say("No, can we move it?");
    await phone.wait(1_500);
    await phone.say("Hello?");
    expect(phone.lastLine()).toBe("One moment, please.");
    await phone.wait(7_000);
    expect(phone.lastLine()).toBe(LIST);
  });

  it("ends every call by its time limit, with a goodbye", async () => {
    const phone = await answerPhone();
    await phone.hear();
    for (let minutes = 0; minutes < 12 && !phone.lastLine().includes("time limit"); minutes += 0.1) {
      await phone.say("Hold on.");
      await phone.wait(4_500);
    }
    expect(phone.lastLine()).toBe("This call has reached its time limit. Goodbye.");
    await expectPoliteEnd(phone);
  });

  it("says a goodbye and its phone number in full at a slow rate, then closes the socket itself if Twilio doesn't", async () => {
    const phone = await answerPhone({ voice: 90 });
    await phone.hear();
    await phone.say("Wrong number.");
    await expectPoliteEnd(phone);
    expect(phone.transcript()).toContain("at 5 5 5, 5 5 5, 0 1 0 8. Goodbye.\n");
    expect(phone.hasClosed()).toBe(true);
    const waiting = await answerPhone();
    await waiting.hear();
    await waiting.say("Wrong number.");
    while (!waiting.hasEnded()) await waiting.wait(500);
    await waiting.wait(20_000);
    expect(waiting.hasClosed()).toBe(false);
  });

  it("asks for a moment when the database is slow, then ends the call", async () => {
    const phone = await answerPhone({ hang: ["open_times"] });
    await confirmName(phone);
    await phone.hear();
    await phone.say("No, can we move it?");
    await phone.wait(6_000);
    expect(phone.lastLine()).toBe("One moment, please.");
    await expectPoliteEnd(phone);
    expect(phone.lastLine()).toContain("Please call us at 5 5 5, 5 5 5, 0 1 0 8 to check your visit.");
  });
});

describe("an answer over the end of a question", () => {
  it.each(["No, that doesn't work.", "I need to move it."])("takes %j once the time was heard", async (words) => {
    const phone = await answerPhone();
    await confirmName(phone);
    await phone.hear("Does that time still");
    await phone.say(words);
    expect(phone.lastLine()).toBe(LIST);
  });

  it("asks again when the time wasn't heard", async () => {
    const phone = await answerPhone();
    await confirmName(phone);
    await phone.hear("I'm calling to");
    await phone.say("No, that doesn't work.");
    expect(phone.lastLine()).toBe(VISIT);
  });

  it("confirms the visit with a yes over the end of the question", async () => {
    const phone = await answerPhone();
    await confirmName(phone);
    await phone.hear("Does that time still");
    await phone.say("Yes, that works.");
    expect(phone.did("appointment_confirm")).toBe(1);
    await expectPoliteEnd(phone);
  });

  it("doesn't start on a second answer while a slow one is worked out", async () => {
    const phone = await answerPhone({ slow: { open_times: 8_500 } });
    await confirmName(phone);
    await phone.hear();
    await phone.say("No, can we move it?");
    await phone.wait(5_100);
    await phone.hear("One moment");
    await phone.say("Yes, that works.");
    await phone.wait(3_000);
    expect(phone.did("appointment_confirm")).toBe(0);
    expect(phone.transcript()).toContain("Assistant: Rick Dawson has three");
  });

  it("ignores a late report about the line before", async () => {
    const phone = await answerPhone();
    await confirmName(phone);
    await phone.hear();
    phone.send({ type: "interrupt", utteranceUntilInterrupt: "Hello, this is", durationUntilInterruptMs: 400 });
    await phone.say("Yes, that works.");
    expect(phone.did("appointment_confirm")).toBe(1);
  });

  it("doesn't offer to book a time they want to skip", async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    await phone.hear();
    await phone.say("Skip the first one.");
    expect(phone.lastLine()).toBe(`Sorry, I didn't catch that. ${LIST}`);
  });

  it("reads two answers that come close together as one", async () => {
    const phone = await answerPhone();
    await confirmName(phone);
    await phone.hear();
    await phone.say("No.");
    await phone.say("That doesn't work.");
    expect(phone.lastLine()).toBe(LIST);
    await phone.hear();
    await phone.say("The first one.");
    expect(phone.did("appointment_reschedule")).toBe(1);
  });
});

describe("what counts as a yes", () => {
  const readBack = async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    await phone.hear("has three");
    await phone.say("The first.");
    expect(phone.lastLine()).toBe(BACK);
    await phone.hear();
    return phone;
  };
  const visitAsked = async () => {
    const phone = await answerPhone();
    await confirmName(phone);
    await phone.hear();
    return phone;
  };
  const BACK = "That's Thursday, December 17 at 9:00am. Should I book it?";
  const changes = (phone: Phone) => phone.did("appointment_reschedule") + phone.did("appointment_confirm");

  const NOT_A_YES = [
    "That's still work time for me", "That's work time", "I'll be there for work", "Okay so", "Will you book it", "Does that work for you", "That's okay, thanks",
    "Good for you", "Right so that's the time", "Good time that is", "Take the time please", "That's right in the middle of work", "It works out to be a problem", "Yes?", "Well",
  ];
  it.each(NOT_A_YES)("asks again after %j, at the read-back and at the visit question", async (words) => {
    const back = await readBack();
    await back.say(words);
    expect(back.lastLine()).toBe(`Sorry, I didn't catch that. Please say yes or no. ${BACK}`);
    expect(changes(back)).toBe(0);
    const visit = await visitAsked();
    await visit.say(words);
    expect(visit.lastLine()).toMatch(/\?$/);
    expect(changes(visit)).toBe(0);
  });

  it.each([
    "Yes", "Go ahead", "Let's do it", "That's the one", "Yes ma'am", "Uh huh", "Mm-hmm", "Right", "Yes, of course", "Yes, Thursday", "Yes, 9 am", "Okay", "Yes, that's okay",
    "Yeah, that works for me", "Sounds good, thank you", "Yes, book it please", "That'll be fine", "Yes it does", "I'll take that one",
  ])("books the time read back after %j", async (words) => {
    const phone = await readBack();
    await phone.say(words);
    expect(phone.asked.at(-1)).toMatchObject({ name: "appointment_reschedule", parameters: { p_starts_at: OPEN_TIMES[0] } });
  });

  it.each(["Yes", "That works for me", "Yes ma'am", "Yes, of course", "Let's do it"])("confirms the visit after %j", async (words) => {
    const phone = await visitAsked();
    await phone.say(words);
    expect(phone.did("appointment_confirm")).toBe(1);
  });

  it.each(["Okay", "Right", "Uh huh", "Never mind"])("checks once after %j to the visit question", async (words) => {
    const phone = await visitAsked();
    await phone.say(words);
    expect(phone.lastLine()).toBe("Just to check. Please say yes or no. Should I keep your visit on Wednesday, December 16 at 10:00am as it is?");
    expect(changes(phone)).toBe(0);
  });

  it.each([["No, that doesn't work", /^All right\. Rick Dawson has three/], ["No I can't", /^All right\. Rick Dawson has three/], ["Never mind", /Your visit stays as it is/]] as const)("takes %j as a no to the time read back", async (words, reply) => {
    const phone = await readBack();
    await phone.say(words);
    expect(phone.lastLine()).toMatch(reply);
    expect(changes(phone)).toBe(0);
  });

  it("reads back a yes that names another day", async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    await phone.hear();
    await phone.wait(3_000);
    await phone.say("Maybe the first one.");
    expect(phone.lastLine()).toBe(BACK);
    await phone.hear();
    await phone.say("Yes, Friday.");
    expect(phone.lastLine()).toBe("That's Friday, December 18 at 9:00am. Should I book it?");
    expect(changes(phone)).toBe(0);
  });

  it("asks for a yes or no after a second unclear answer, then takes one", async () => {
    const back = await readBack();
    await back.say("That's work time");
    await back.hear();
    await back.say("Okay so");
    expect(back.lastLine()).toBe(`Sorry, I didn't catch that. Please say yes or no. ${BACK}`);
    await back.hear();
    await back.say("Yes.");
    expect(back.did("appointment_reschedule")).toBe(1);
    const visit = await visitAsked();
    await visit.say("That's work time");
    await visit.hear();
    await visit.say("Okay so");
    expect(visit.lastLine()).toBe("Just to check. Please say yes or no. Should I keep your visit on Wednesday, December 16 at 10:00am as it is?");
    await visit.hear();
    await visit.say("Yes.");
    expect(visit.did("appointment_confirm")).toBe(1);
  });
});

/** An answer that opens with a clear yes confirms the visit that's already booked. */
const AGREES = [
  "Yes, we'll be home", "Yep, see you then", "Yeah, that should be fine", "Yessir, we'll be there", "Sure, my wife will be home", "Absolutely, come on over", "Yes, that's still good for us",
  "Yes, my daughter will let you in", "Yes, Wednesday at 10 is good", "Yes, the 16th is fine", "Yes, in the morning is good", "Hello, yes, we'll be home", "Yes, see you tomorrow", "Yes that's fine, you can end the call now",
  "Sounds good to me", "Yes, I think so", "Yes, that's great, see you then", "Yes, all good", "Oh yes, I've got it on my calendar", "Go ahead", "He was here last year, lovely man. Yes, that's perfect, thank you.", "That should be fine",
  "confirm", "please confirm it", "Can you confirm it?", "Yes, please confirm", "I'd like to confirm my visit",
];
/** An answer with a question, a no, a contrast, a change, or another day or time asks. */
const ASKS = [
  "Yes, push it back", "Yes, hold off", "Yes, I decline", "Yes, I'm busy that day", "Yes, but I'm out of town", "Yes, except the garage", "Yes, unless it rains", "Yes, if my son is home", "Yes, not that day",
  "Yeah, I won't be there", "Yes, I'd like to move it", "Yes, later is better", "Yes, who is coming?", "Yes, what time is it", "Yeah, and will he call first", "Yes, is he bringing a ladder", "Yes, he has a ladder?",
  "Yes, Thursday", "Yes, at 11", "Yes, 2pm", "Yes, the 17th", "Yes, in the afternoon", "Yes, next week", "Yes, Wednesday next week", "Yes, December 18", "Yes, this evening", "Yes, today", "Yeah right",
  "Yes, this is Becky", "Yes, I'm Becky", "Yes, maybe", "Yes, I'm sick", "Yes, sorry, wrong day", "Yes, let me check", "Yes, it's already fixed", "Yes, I'll call you back",
  "He was late last time. Yes, who is coming", "I can't do that. Yes, another day", "Yes, I'm here", "My wife said so", "Yes, confirm it with my wife first", "Don't confirm it", "Yes, I'll be at work", "Yes. You didn't call me last time",
];
describe("a yes to the visit that's booked", () => {
  const visitAsked = async () => {
    const phone = await answerPhone();
    await confirmName(phone);
    await phone.hear();
    return phone;
  };
  it.each(AGREES)("confirms at once: %s", async (words) => {
    const phone = await visitAsked();
    await phone.say(words);
    expect(phone.did("appointment_confirm")).toBe(1);
    expect(phone.did("contact_opt_out_by_phone")).toBe(0);
  });
  it.each(ASKS)("asks: %s", async (words) => {
    const phone = await visitAsked();
    await phone.say(words);
    expect(phone.did("appointment_confirm") + phone.did("appointment_reschedule") + phone.did("contact_opt_out_by_phone")).toBe(0);
    expect(phone.lastLine()).toMatch(/\?$/);
  });
  it.each(["My sister lives there", "Yes, hold off", "Yes, I decline"])("asks for a yes or no after %j, and a plain yes then confirms", async (words) => {
    const phone = await visitAsked();
    await phone.say(words);
    expect(phone.lastLine()).toMatch(/Please say yes or no\. Should I keep your visit on Wednesday, December 16 at 10:00am as it is\?$/);
    await phone.hear();
    await phone.say("Yes.");
    expect(phone.did("appointment_confirm")).toBe(1);
  });
  it("doesn't count before the time was heard, even with a fast voice", async () => {
    const phone = await answerPhone({ voice: 90 });
    await confirmName(phone);
    await phone.hear("I'm calling to");
    await phone.say("Yes, we'll be home.");
    expect(phone.did("appointment_confirm")).toBe(0);
  });
  it("doesn't count over the start of the question when Twilio reports nothing", async () => {
    const phone = await answerPhone();
    await confirmName(phone);
    await phone.wait(2_500);
    phone.send({ type: "prompt", voicePrompt: "Yes, we'll be home.", lang: "en-US", last: true });
    await phone.wait(600);
    expect(phone.did("appointment_confirm")).toBe(0);
    expect(phone.lastLine()).toMatch(/^Please say yes or no\. Should I keep your visit on/);
  });
  it.each(["I'm here.", "Yes, sorry, I can hear you."])("repeats the question after %j", async (words) => {
    const phone = await visitAsked();
    await phone.say(words);
    expect(phone.lastLine()).toBe(VISIT);
  });
  it("stays strict for a new time", async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    await phone.hear("has three");
    await phone.say("The first.");
    await phone.hear();
    await phone.say("Yes, we'll be home.");
    expect(phone.did("appointment_reschedule")).toBe(0);
    expect(phone.lastLine()).toBe("Sorry, I didn't catch that. Please say yes or no. That's Thursday, December 17 at 9:00am. Should I book it?");
  });
});

describe("who answered", () => {
  it("says it's an automated assistant to someone who asks, then asks its question again", async () => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say("Are you a real person?");
    expect(phone.lastLine()).toBe("I'm an automated assistant, not a person. Is this Becky Turner?");
    await phone.hear();
    await phone.say("Yes.");
    await phone.hear();
    await phone.say("Are you a real person?");
    expect(phone.lastLine()).toBe(`I'm an automated assistant, not a person. ${VISIT}`);
    await phone.hear();
    await phone.say("No, can we move it?");
    await phone.hear();
    await phone.say("Is this a robot?");
    expect(phone.lastLine()).toBe(`I'm an automated assistant, not a person. ${LIST}`);
    await phone.hear();
    await phone.say("The second one.");
    expect(phone.did("appointment_reschedule")).toBe(1);
  });
  it("still gives the number to someone who asks for a person", async () => {
    const phone = await answerPhone();
    await confirmName(phone);
    await phone.hear();
    await phone.say("Can I talk to a real person?");
    expect(phone.lastLine()).toMatch(/^I can't connect you to a person/);
  });
  it("leaves the voicemail line when a greeting goes on after the name", async () => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say("Hi, this is Becky.");
    await phone.say("Please leave me a message.");
    expect(phone.lastLine()).toMatch(/^Hello, this is the automated scheduling assistant/);
    await expectPoliteEnd(phone);
  });
  it.each(["Yes, but I'm busy right now.", "This is Becky, I'm out at the moment."])("reads the visit after %j", async (words) => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say(words);
    expect(phone.lastLine()).toBe(`Thank you. ${VISIT}`);
    expect(phone.outcomes()).toEqual(["answered"]);
  });
  it.each([["No.", "unconfirmed"], ["She's not here.", "unconfirmed"], ["Sorry, wrong number.", "wrong_person"]])("stores %j as %s, and says goodbye", async (words, outcome) => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say(words);
    expect(phone.outcomes()).toEqual([outcome]);
    expect(phone.lastLine()).toMatch(/^Thank you, and sorry to bother you\./);
    expect(phone.did("reminder_visit")).toBe(0);
    await expectPoliteEnd(phone);
  });
});

describe("an answer over the goodbye to a silent line", () => {
  const leave = async (start?: (phone: Phone) => Promise<void>, options = {}) => {
    const phone = await answerPhone(options);
    await start?.(phone);
    while (!/can't hear/.test(phone.lastLine())) await phone.wait(500);
    await phone.wait(1_000);
    return phone;
  };
  it("brings the call back, and stores the answer and not the silence", async () => {
    const phone = await leave();
    expect(phone.outcomes()).toEqual([]);
    await phone.say("Yes, this is Becky.");
    expect(phone.lastLine()).toBe(`Thank you. ${VISIT}`);
    await phone.hear();
    await phone.say("Yes, we'll be home.");
    expect(phone.did("appointment_confirm")).toBe(1);
    expect(phone.outcomes()).toEqual(["answered"]);
    await expectPoliteEnd(phone);
  });
  it("takes a choice from the list", async () => {
    const phone = await leave(askToMove);
    await phone.say("The second one.");
    expect(phone.asked.at(-1)).toMatchObject({ name: "appointment_reschedule", parameters: { p_starts_at: OPEN_TIMES[1] } });
  });
  it.each(["Yes.", "Hello?", "Mm-hmm."])("asks the question again after %j, which may only mean they're there", async (words) => {
    const phone = await leave(confirmName);
    await phone.say(words);
    expect(phone.lastLine()).toBe(VISIT);
    expect(phone.did("appointment_confirm")).toBe(0);
    await phone.hear();
    await phone.say("Yes.");
    expect(phone.did("appointment_confirm")).toBe(1);
  });
  it("stops as soon as they speak, and confirms a full yes", async () => {
    const phone = await answerPhone();
    await confirmName(phone);
    while (!/can't hear/.test(phone.lastLine())) await phone.wait(100);
    await phone.wait(700);
    await phone.say("Yes, sorry, I'm here, that's fine.");
    expect(phone.transcript()).not.toContain("let you go");
    expect(phone.did("appointment_confirm")).toBe(1);
    await expectPoliteEnd(phone);
  });
  it("says the goodbye again, in full, when a sound stopped it and no words follow", async () => {
    const phone = await leave(confirmName);
    phone.send({ type: "interrupt", utteranceUntilInterrupt: "I can't hear", durationUntilInterruptMs: 900 });
    await expectPoliteEnd(phone);
    expect(phone.transcript().split("I can't hear you, so")).toHaveLength(3);
  });
  it("comes back once, then ends", async () => {
    const phone = await leave(confirmName);
    await phone.say("Hello?");
    await phone.wait(30_000);
    while (!/can't hear/.test(phone.lastLine())) await phone.wait(500);
    await phone.wait(1_000);
    await phone.say("Hello?");
    expect(phone.lastLine()).toMatch(/^I can't hear you/);
    await expectPoliteEnd(phone);
  });
  it("lets a goodbye be one, and stores the silence when the line closes", async () => {
    const phone = await leave();
    await phone.say("Okay, bye.");
    expect(phone.lastLine()).toMatch(/^Sorry, I can't hear anyone\./);
    await expectPoliteEnd(phone);
    expect(phone.outcomes()).toEqual(["unconfirmed"]);
    const left = await leave();
    left.hangUp();
    await left.wait(100);
    expect(left.outcomes()).toEqual(["unconfirmed"]);
  });
  it("still takes a request to stop", async () => {
    const phone = await leave();
    await phone.say("Stop calling me.");
    expect(phone.lastLine()).toMatch(NO_MORE_CALLS);
    await expectPoliteEnd(phone);
    expect(phone.outcomes()).toEqual(["opted_out"]);
  });
  it("doesn't come back near the time limit", async () => {
    const phone = await answerPhone();
    await confirmName(phone);
    const startedAt = Date.now();
    while (Date.now() - startedAt < 8.3 * 60_000) {
      await phone.wait(18_000);
      await phone.say("Can you repeat that?");
    }
    while (!/can't hear/.test(phone.lastLine())) await phone.wait(500);
    expect(Date.now() - startedAt).toBeGreaterThan(8.9 * 60_000);
    expect(Date.now() - startedAt).toBeLessThan(10 * 60_000);
    await phone.say("Hello?");
    expect(phone.lastLine()).toMatch(/^I can't hear you/);
    await expectPoliteEnd(phone);
  });
});

it.each(["Hi, this is Becky, I'm not here right now.", "I'm Turner, Bob Turner.", "It's Becky you want, I'll take a message.", "I'm Becky, but not Becky Turner."])("asks again, and never reads the visit, after %j", async (text) => {
  const phone = await answerPhone();
  await phone.hear();
  await phone.say(text);
  expect(phone.lastLine()).toBe("I need to check who I'm speaking with before I go on. Is this Becky Turner? Please say yes or no.");
  expect(phone.outcomes()).toEqual([]);
  expect(phone.did("reminder_visit")).toBe(0);
});

describe("someone says that the customer has died", () => {
  const SORRY = "I'm very sorry for your loss. We won't call again about this visit. You can reach us at 5 5 5, 5 5 5, 0 1 0 8. Goodbye.";
  const saidOnce = (phone: Phone) => phone.transcript().split("sorry for your loss").length - 1;

  it("says it's sorry once at the name, and nothing about the visit", async () => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say("She passed away.");
    expect(phone.lastLine()).toBe(SORRY);
    await phone.hear("sorry for your loss.");
    await phone.say("She died last month.");
    await expectPoliteEnd(phone);
    expect(saidOnce(phone)).toBe(1);
    expect(phone.lastLine()).toBe(SORRY);
    expect(phone.outcomes()).toEqual(["customer_died"]);
    expect(phone.did("reminder_visit")).toBe(0);
  });

  it("counts over the opening, and stops it", async () => {
    const phone = await answerPhone();
    await phone.wait(1_500);
    await phone.say("Becky's dead.");
    expect(phone.lastLine()).toBe(SORRY);
    await expectPoliteEnd(phone);
  });

  it.each([["after the visit was read", confirmName], ["over the open times", askToMove]] as const)("counts %s, and changes nothing about the visit", async (_when, start) => {
    const phone = await answerPhone();
    await start(phone);
    await phone.hear(phone.lastLine() === LIST ? "has three" : "calling to remind");
    await phone.say("Becky died last month.");
    expect(phone.lastLine()).toBe(SORRY);
    await expectPoliteEnd(phone);
    expect(phone.outcomes()).toEqual(["answered", "customer_died"]);
    expect(phone.did("appointment_confirm") + phone.did("appointment_reschedule")).toBe(0);
  });

  it("replaces a goodbye to someone else, and one to a silent line", async () => {
    const someone = await answerPhone();
    await someone.hear();
    await someone.say("She's not here.");
    await someone.hear("sorry to bother you.");
    await someone.say("She passed away.");
    expect(someone.lastLine()).toBe(SORRY);
    await expectPoliteEnd(someone);
    const silent = await answerPhone();
    while (!/can't hear/.test(silent.lastLine())) await silent.wait(500);
    await silent.wait(1_000);
    await silent.say("She passed away.");
    expect(silent.lastLine()).toBe(SORRY);
    await expectPoliteEnd(silent);
    expect(silent.outcomes()).toEqual(["customer_died"]);
  });

  it("saves a request to stop as well, and still says only that it's sorry", async () => {
    const together = await answerPhone();
    await together.hear();
    await together.say("She died, stop calling us.");
    expect(together.lastLine()).toBe(SORRY);
    expect(together.did("contact_opt_out_by_phone")).toBe(1);
    await expectPoliteEnd(together);
    const after = await answerPhone();
    await after.hear();
    await after.say("She passed away.");
    await after.hear("sorry for your loss.");
    await after.say("Please stop calling.");
    await expectPoliteEnd(after);
    expect(after.lastLine()).toBe(SORRY);
    expect(after.did("contact_opt_out_by_phone")).toBe(1);
  });

  it("says nothing else while the record is being saved", async () => {
    const phone = await answerPhone({ slow: { reminder_call_outcome: 1_500 } });
    await phone.hear();
    await phone.say("She passed away.");
    await phone.wait(300);
    await phone.say("Yes.");
    await phone.wait(4_000);
    expect(phone.lastLine()).toBe(SORRY);
    expect(phone.transcript()).not.toContain("I nee");
    await expectPoliteEnd(phone);
    expect(phone.did("reminder_visit")).toBe(0);
  });

  it("is the last word when they ask to stop first", async () => {
    const phone = await answerPhone({ slow: { contact_opt_out_by_phone: 1_500 } });
    await phone.hear();
    phone.send({ type: "prompt", voicePrompt: "Stop calling.", lang: "en-US", last: true });
    await phone.wait(200);
    phone.send({ type: "prompt", voicePrompt: "She passed away.", lang: "en-US", last: true });
    await phone.wait(300);
    expect(phone.lastLine()).toBe(SORRY);
    await phone.wait(3_000);
    expect(phone.lastLine()).toBe(SORRY);
    await expectPoliteEnd(phone);
    expect(phone.outcomes()).toContain("customer_died");
  });

  it("keeps the record when the database can't take it, and promises nothing when it can't be kept", async () => {
    const kept: unknown[] = [];
    const phone = await answerPhone({ refuse: ["reminder_call_outcome"], keepDeath: async (call) => void kept.push(call) });
    await phone.hear();
    await phone.say("She passed away.");
    expect(phone.lastLine()).toBe(SORRY);
    expect(kept).toEqual([{ reminderId: "00000000-0000-4000-8000-000000000001", callSid: `CA${"a".repeat(32)}` }]);
    const lost = await answerPhone({ refuse: ["reminder_call_outcome"], keepDeath: async () => { throw new Error("no storage"); } });
    await lost.hear();
    await lost.say("She passed away.");
    expect(lost.lastLine()).toBe("I'm very sorry for your loss. You can reach us at 5 5 5, 5 5 5, 0 1 0 8. Goodbye.");
    await expectPoliteEnd(lost);
  });

  it("records it when they hang up on the last word", async () => {
    const phone = await answerPhone();
    await phone.hear();
    phone.send({ type: "prompt", voicePrompt: "She passed away", lang: "en-US", last: false });
    await phone.wait(100);
    phone.hangUp();
    await phone.wait(100);
    expect(phone.outcomes()).toEqual(["customer_died"]);
  });

  it("goes on with the call when it's their phone that died", async () => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say("Sorry, my phone died.");
    expect(phone.lastLine()).toMatch(/Is this Becky Turner\?/);
    expect(phone.outcomes()).toEqual([]);
  });
});

describe("a request for no more calls", () => {
  const expectOptOut = async (phone: Phone) => {
    expect(phone.did("contact_opt_out_by_phone")).toBe(1);
    expect(phone.lastLine()).toMatch(NO_MORE_CALLS);
    await expectPoliteEnd(phone);
    expect(phone.lastLine()).toMatch(NO_MORE_CALLS);
  };

  it("counts over the opening, before the name", async () => {
    const phone = await answerPhone();
    await phone.wait(1_000);
    await phone.say("Stop calling me.");
    await expectOptOut(phone);
    expect(phone.outcomes()).toEqual(["opted_out"]);
  });

  it.each(["Thank you, and sorry to bother you.", "0 1 0 8. Goodbye."])("counts over a goodbye to someone else, at %j", async (heard) => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say("No, wrong number.");
    await phone.hear(heard);
    await phone.say("Please don't call anymore.");
    await expectOptOut(phone);
  });

  it("counts over Done, and keeps the booking", async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    await phone.hear();
    await phone.say("The second one.");
    await phone.hear("Done.");
    await phone.say("And I don't want these calls.");
    await expectOptOut(phone);
    expect(phone.did("appointment_reschedule")).toBe(1);
  });

  it("counts once when it's said again over its own goodbye", async () => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say("Stop calling me.");
    await phone.hear("I've noted that");
    await phone.say("Just stop calling.");
    await expectOptOut(phone);
  });

  it("counts when they begin just before the line closes", async () => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say("No, wrong number.");
    await phone.wait(timeToSay(phone.lastLine()) + 1_500 - 400 - 700);
    expect(phone.hasEnded()).toBe(false);
    await phone.say("Please don't call anymore.");
    await expectOptOut(phone);
  });

  it("closes the line on someone who never stops talking", async () => {
    const phone = await answerPhone();
    await phone.hear();
    await phone.say("No, wrong number.");
    for (let seconds = 0; seconds < 40; seconds += 1) {
      phone.send({ type: "prompt", voicePrompt: "and another thing", lang: "en-US", last: false });
      await phone.wait(1_000);
    }
    expect(phone.hasEnded()).toBe(true);
  });

  it("changes nothing for anything else said over a goodbye, which is said in full", async () => {
    const phone = await answerPhone();
    await askToMove(phone);
    await phone.hear();
    await phone.say("The second one.");
    await phone.hear("Done.");
    await phone.say("No, wait, can we move it?");
    expect(phone.did("open_times")).toBe(1);
    await expectPoliteEnd(phone);
    expect(phone.transcript()).toContain("is now on Thursday, December 17 at 1:00pm with Rick Dawson. Thank you, goodbye.");
    expect(phone.did("appointment_reschedule")).toBe(1);
  });

  it("counts while a slow answer is worked out", async () => {
    const phone = await answerPhone({ hang: ["open_times"] });
    await confirmName(phone);
    await phone.hear();
    await phone.say("No, can we move it?");
    await phone.say("Actually, stop calling me.");
    await expectOptOut(phone);
  });

  it("is the last thing the call answers when a slow answer comes later", async () => {
    const phone = await answerPhone({ slow: { open_times: 4_000 } });
    await confirmName(phone);
    await phone.hear();
    await phone.say("No, can we move it?");
    await phone.say("Actually, stop calling me.");
    await phone.wait(4_000);
    expect(phone.did("open_times")).toBe(1);
    await expectOptOut(phone);
  });

  it("counts when they hang up on the last word", async () => {
    const phone = await answerPhone();
    await phone.hear();
    phone.send({ type: "prompt", voicePrompt: "stop calling me", lang: "en-US", last: false });
    await phone.wait(10);
    phone.hangUp();
    await phone.wait(10);
    expect(phone.did("contact_opt_out_by_phone")).toBe(1);
  });

  it.each([{ refuse: ["contact_opt_out_by_phone"] }, { hang: ["contact_opt_out_by_phone"] }])("tries again when it can't be saved, and never says it was (%j)", async (trouble) => {
    const phone = await answerPhone(trouble);
    await phone.hear();
    await phone.say("Stop calling me.");
    await phone.wait(5_000);
    expect(phone.did("contact_opt_out_by_phone")).toBe(3);
    expect(phone.lastLine()).toBe("I'm sorry, your request to stop these calls hasn't been saved yet. I'll keep trying. You can also call us at 5 5 5, 5 5 5, 0 1 0 8 and ask for the calls to stop. Goodbye.");
    await expectPoliteEnd(phone);
  });

  it("keeps a request the database couldn't take, and saves it as soon as it can", async () => {
    const kept = new Map<string, unknown>();
    const alarms: number[] = [];
    const state = {
      storage: {
        put: async (key: string, value: unknown) => void kept.set(key, value),
        get: async (key: string) => kept.get(key),
        delete: async (key: string) => kept.delete(key),
        setAlarm: async (at: number) => void alarms.push(at),
      },
    } as unknown as DurableObjectState;
    const phone = await answerPhone({ refuse: ["contact_opt_out_by_phone"], keepOptOut: async (number) => void kept.set("unsaved-opt-out", number) });
    await phone.hear();
    await phone.say("Stop calling me.");
    expect([...kept.values()]).toEqual(["+15555550174"]);

    let isDown = true;
    const saved: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (isDown) return Response.json({}, { status: 500 });
      saved.push(String(init.body));
      return Response.json(1);
    });
    const { CallSessionObject } = createWorker();
    const object = new CallSessionObject(state, { SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_SERVICE_ROLE_KEY: "test" } as never);
    await object.alarm();
    expect(alarms).toHaveLength(1);
    isDown = false;
    await object.alarm();
    await object.alarm();
    expect(saved).toEqual([JSON.stringify({ p_phone: "+15555550174", p_channel: "voice" })]);
    expect(kept.size).toBe(0);
  });
});
