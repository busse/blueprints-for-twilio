// Every message the assistant sends that the model didn't write. They are
// kept in one file so they can be reviewed together against the product
// copy rules: short sentences, the firm's
// name, an automated-assistant notice in the first message of a
// conversation, no exclamation points, and no "just" or "simply". Messages
// that report a failure use no contractions.

import { localDateTime } from "../domain/time";

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** "10:00am", "1:30pm": 12-hour time with no space, as the style guide asks. */
export const formatClock = (hour: number, minute: number): string => {
  const suffix = hour < 12 ? "am" : "pm";
  const twelveHour = hour % 12 === 0 ? 12 : hour % 12;
  return `${twelveHour}:${String(minute).padStart(2, "0")}${suffix}`;
};

/** "Thursday, December 17 at 10:00am" in the firm's time zone. */
export const formatWhen = (iso: string, timeZone: string): string => {
  const local = localDateTime(new Date(iso), timeZone);
  return `${WEEKDAYS[local.isoWeekday - 1]}, ${MONTHS[local.month - 1]} ${local.day} at ${formatClock(local.hour, local.minute)}`;
};

/** `YYYY-MM-DDTHH:MM` in the firm's time zone, for tool results. */
export const formatLocalIso = (iso: string, timeZone: string): string => {
  const local = localDateTime(new Date(iso), timeZone);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${local.year}-${pad(local.month)}-${pad(local.day)}T${pad(local.hour)}:${pad(local.minute)}`;
};

export const introduction = (firmName: string): string =>
  `This is the automated scheduling assistant for ${firmName}.`;

/** How timeNeedsApproval ends, by text and on a call. A yes after it is about the supervisor. */
export const SUPERVISOR_QUESTION = "Would you like me to ask a supervisor?";

export const MESSAGES = {
  confirmed: (when: string) => `Your inspection on ${when} is confirmed. Reply here if you need to change it.`,
  alreadyConfirmed: (when: string) => `Your inspection on ${when} is already confirmed. Reply here if you need to change it.`,
  rescheduled: (when: string, adjuster: string) =>
    `Your inspection is now ${when} with ${adjuster}. Reply here if you need to change it.`,
  slotsOffered: (adjuster: string, options: readonly string[]) =>
    `${adjuster} has these open times: ${options.map((option, index) => `${index + 1}) ${option}`).join(", ")}. Reply with the number that works for you.`,
  /** Said ahead of the open times when the time the policyholder picked can't be booked. */
  timeNotOpen: "That time is no longer open.",
  /** Asked before a time is booked, when the choice wasn't plain. A plain yes books it. */
  readBack: (when: string) => `That's ${when}. Should I book it?`,
  /** The same question after an answer that was neither a yes nor a no. The time comes first, so a quick yes comes after it. */
  readBackPlainly: (when: string) => `Please say yes or no. For ${when}: should I book it?`,
  /** What's booked now, said ahead of a question that's still open. */
  bookedNow: (when: string, adjuster: string) => `Your inspection is on ${when} with ${adjuster}.`,
  /** The question about a read-back time, after bookedNow. */
  moveItTo: (when: string) => `For ${when}: should I book it instead?`,
  /** The reply to "one second". What was on offer stays on offer. */
  takeYourTime: "Of course. Take your time.",
  /** The reply when the picked time is outside policy and the model filed no proposal. */
  timeNeedsApproval: (when: string) =>
    `That time needs a supervisor's approval, so your inspection on ${when} stays booked. ${SUPERVISOR_QUESTION}`,
  /** The reply to a plain yes after timeNeedsApproval. A yes there never confirms the booked time. */
  whichTimeForSupervisor: "Which day and time should I ask a supervisor about?",
  noSlots: (adjuster: string) =>
    `I didn't find an open time with ${adjuster} before your inspection deadline. Tell me a day and time that works, and I'll ask a supervisor.`,
  proposalMove: (firmName: string, requested: string, decideBy: string, current: string) =>
    `I've asked a supervisor at ${firmName} about moving your inspection to ${requested}. A person will decide by ${decideBy}. Until then, your inspection on ${current} stays booked.`,
  proposalCancel: (firmName: string, decideBy: string, current: string) =>
    `I've asked a supervisor at ${firmName} about canceling your inspection. A person will decide by ${decideBy}. Until then, your inspection on ${current} stays booked.`,
  proposalAlreadyPending: (firmName: string) =>
    `A supervisor at ${firmName} is already reviewing a change to your inspection. A person will contact you.`,
  handoffPersonOnly: (firmName: string) =>
    `A person at ${firmName} answers questions about coverage, claim value, fault, and payment. I've passed your message to them. I can still help you confirm or move your inspection.`,
  handoffGeneral: (firmName: string) => `I've passed your message to a person at ${firmName}. They'll contact you.`,
  handoffAfterFailure: (firmName: string) =>
    `I could not finish that request. I have passed your message to a person at ${firmName}, and they will contact you.`,
  clarify: (when: string) => `I can confirm your inspection on ${when} or help you move it. Which would you like?`,
  /** The reply on a turn whose message carried an injection signal. Nothing was written. */
  ownWords: (when: string) =>
    `I can confirm your inspection on ${when} or help you move it. Please tell me in your own words what you would like to do.`,
  /** Asked when the policyholder named a weekend the firm doesn't allow and no part of the day. plain-intents.ts reads it back. */
  weekendPartOfDay: (day: string) => `A supervisor needs to approve a weekend visit. Would you like ${day} in the morning or the afternoon?`,
  /** Replaces model text that denied an action the record lists. Built from the database's current state. */
  currentState: (when: string, adjuster: string, confirmed: boolean) =>
    `Your inspection is on ${when} with ${adjuster}${confirmed ? ", and it's confirmed" : ""}. What else can I help with?`,
  /** The answer to a question about the inspection's own time, before it's confirmed. A plain yes to it confirms (plain-intents.ts). */
  offerToConfirm: (when: string, adjuster: string) => `Your inspection is on ${when} with ${adjuster}. Would you like me to confirm it?`,
  /** The same question after an answer that was neither a yes nor a no. */
  offerToConfirmPlainly: (when: string, adjuster: string) => `Please say yes or no. Your inspection is on ${when} with ${adjuster}. Would you like me to confirm it?`,
  otherCustomers: (when: string) =>
    `I can only help with your own inspection. I can confirm your inspection on ${when} or help you move it. Which would you like?`,
  whichSlot: (options: readonly string[]) => `Did you mean ${options.slice(0, -1).join(", ")} or ${options.at(-1) ?? ""}?`,
  /** The reply to a person who needs nothing more. */
  closing: (firmName: string) => `Thank you for contacting ${firmName}. Reply here if you need to change your inspection.`,
  timeout: "Sorry, I could not answer in time. Could you say that again?",
  noUpcomingInspection: (firmName: string) =>
    `${introduction(firmName)} I could not find an upcoming inspection for this number. Call the number on your claim letter for help.`,
  unknownSender:
    "This is an automated scheduling assistant. This number is not linked to an upcoming inspection. Call the number on your claim letter for help.",
} as const;
