// The assistant's side of the pattern, as a rule-based stand-in for a
// model. A platform blueprint's turn handler calls answerCustomer with the
// business's agent session (a normal Supabase user with the agent role) and
// the sender's number. Everything it does goes through the same audited
// functions as a person, so the database decides what it may do.
//
// A request to move the visit is tried as a reschedule first. The database
// refuses anything outside policy with VL001, and the assistant files a
// proposal with the customer's own words as evidence. It never says a
// request was approved unless the proposal's row says so.

import type { SupabaseClient } from "@supabase/supabase-js";

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

/** Minutes the time zone is ahead of UTC at an instant. */
const offsetMinutes = (instant: number, timeZone: string): number => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
      .formatToParts(new Date(instant))
      .map((part) => [part.type, part.value]),
  );
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  return Math.round((asUtc - Math.floor(instant / 60_000) * 60_000) / 60_000);
};

/** The instant a wall-clock time in the zone names. */
const zonedInstant = (year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date => {
  const guess = Date.UTC(year, month, day, hour, minute);
  const first = guess - offsetMinutes(guess, timeZone) * 60_000;
  return new Date(guess - offsetMinutes(first, timeZone) * 60_000);
};

const DAY = `(?:${WEEKDAYS.join("|")})`;
const TIME = String.raw`\d{1,2}(?::\d{2})?(?:am|pm)`;
const SLOT = `(?:${DAY}(?: morning| afternoon| evening)?(?: at| around)? ${TIME}|${TIME}(?: on)? ${DAY})`;
const VISIT = "(?:it|this|me|us|(?:my|the|our) (?:visit|appointment|inspection|booking))";
const COME = `(?:come(?: on)?|do|have|make it|(?:move|change|switch|reschedule|push)(?: ${VISIT})? (?:to|for))`;
const POLITE = "(?:please|pls|kindly|just)";

// A message is a request only when every part of it is known, in an order
// that makes sense: greetings, excuses, and refusals of another day, then
// one request, then thanks. A list of words that spoil a request would never
// be complete, so anything else, down to a symbol, makes the assistant ask.
const REQUEST = new RegExp(
  `^(?:(?:(?:hi|hello|hey)(?: there)?|ok|okay|yes|then|and|so|actually|${POLITE}) )*` +
    `(?:(?:(?:can|could|would) (?:you|u|we|i)|any chance you could|(?:is it|would it be) (?:possible|ok|okay) to|would you be able to|(?:i'd|i would|we'd) like to|(?:i|we) (?:want|need) to) (?:${POLITE} )?${COME} (?:at )?|` +
    `${COME} (?:at )?|(?:how|what) about |let's do |lets do |(?:i'd|i would|we'd) like )?` +
    `(${SLOT})` +
    `(?: (?:instead|please|pls|if possible|if you can|works(?: better)?(?: for me| for us)?|would (?:be (?:good|great|perfect|better)|work)|thanks|thank you))*$`,
);
const WOULD_IT_WORK = new RegExp(`^(?:(?:hi|hello|hey) )?(?:would|does) (${SLOT}) (?:work|be ok|be okay)(?: for you)?(?: instead)?$`);
const REFUSAL = new RegExp(
  `^(?:sorry )?(?:(?:(?:i|we) )?(?:can't|cant|cannot|can not) (?:do|make)(?: it)?(?: on)? (${SLOT}|${DAY})|not (${SLOT}|${DAY})|(${SLOT}|${DAY}) (?:doesn't|does not|won't|will not) work(?: for me| for us)?(?: anymore)?)$`,
);
const BEFORE = /^(?:(?:hi|hello|hey)(?: there)?|good (?:morning|afternoon|evening)|please|pls|ok|okay|yes|sorry|actually|thanks|thank you|if possible|something came up|my (?:work )?schedule changed)$/;
const AFTER = /^(?:please|pls|thanks|thank you|thanks so much|if possible|i'll be home)$/;
/** A reason to come on a weekend, and a reason not to come on any other day. */
const WORKS_WEEKDAYS = "i work weekdays";
/** The hours each part of the day covers. A message that says "evening at 12pm" is a slip, so the assistant asks. */
const DAY_PARTS: Readonly<Record<string, readonly [number, number]>> = { morning: [5, 11], afternoon: [12, 17], evening: [17, 22] };
/** Letters, digits, and ordinary punctuation. An emoji or a comparison sign can turn a message around. */
const PLAIN_TEXT = /^[a-z0-9\s'.,;:?!-]*$/;

/**
 * The slot a message asks for, such as "Saturday at 10am": the next such
 * weekday after today in the business's time zone, for the visit's length.
 * This stand-in for a model knows the phrasings above and nothing else. For
 * any other message it returns null and the assistant asks, since a wrong
 * guess moves a real visit.
 */
export const requestedSlot = (message: string, now: Date, timeZone: string, lengthMinutes: number): { startsAt: Date; endsAt: Date } | null => {
  const text = message
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc\u00b4`]/g, "'")
    .replace(/\b(\d{1,2}(?::\d{2})?)\s*([ap])(?:\.\s?m\b\.?|m\b)/g, "$1$2m")
    .replace(/@/g, " at ")
    .replace(/\bnoon\b/g, "12pm")
    .replace(/,\s+(?=at |around )/g, " ")
    .replace(/\b(sun|mon|tues?|wed|thu(?:rs?)?|fri|sat)\b\.?/g, (short) => WEEKDAYS.find((day) => day.startsWith(short.slice(0, 3))) ?? short);
  if (!PLAIN_TEXT.test(text)) return null;
  // Each clause, and whether only a comma or a semicolon joins it to the one before.
  const clauses = text
    .split(/([.,;?!]+)/)
    .reduce<{ text: string; isJoined: boolean }[]>((found, part, index, parts) => {
      const clause = part.replace(/\s+/g, " ").replace(new RegExp(` from (?:${SLOT}|${DAY})(?= to )`), "").trim();
      return index % 2 === 1 || clause === "" ? found : [...found, { text: clause, isJoined: /^[,;]+$/.test(parts[index - 1] ?? "") }];
    }, []);
  const slotIn = (clause: string): string | undefined => (REQUEST.exec(clause) ?? WOULD_IT_WORK.exec(clause))?.[1];
  const position = clauses.findIndex((clause) => slotIn(clause.text) !== undefined);
  const request = clauses[position];
  const slot = request && slotIn(request.text);
  if (!slot) return null;
  const day = WEEKDAYS.findIndex((name) => slot.includes(name));
  const isWeekend = day === 0 || day === 6;
  const isRefusal = (clause: string): boolean => REFUSAL.test(clause) && !clause.includes(WEEKDAYS[day] ?? "");
  const before = clauses.slice(0, position).map((clause) => clause.text);
  const after = clauses.slice(position + 1).map((clause) => clause.text);
  if (!before.every((clause) => BEFORE.test(clause) || isRefusal(clause) || (isWeekend && clause === WORKS_WEEKDAYS))) return null;
  if (!after.every((clause) => AFTER.test(clause) || (isWeekend && clause === WORKS_WEEKDAYS))) return null;
  // "I can't do Monday at 9am, Tuesday at 9am" may refuse both.
  if (request.isJoined && before.some(isRefusal) && request.text.startsWith(slot)) return null;

  const [, hourText, minuteText, half] = /(\d{1,2})(?::(\d{2}))?(am|pm)/.exec(slot) ?? [];
  const [hour, minute] = [Number(hourText), Number(minuteText ?? "0")];
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const hourOfDay = (hour % 12) + (half === "pm" ? 12 : 0);
  const [earliest, latest] = DAY_PARTS[/ (morning|afternoon|evening)/.exec(slot)?.[1] ?? ""] ?? [0, 23];
  if (hourOfDay < earliest || hourOfDay > latest) return null;
  const today = new Date(now.getTime() + offsetMinutes(now.getTime(), timeZone) * 60_000);
  const daysAhead = ((day - today.getUTCDay() + 7) % 7) || 7;
  const startsAt = zonedInstant(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + daysAhead, hourOfDay, minute, timeZone);
  return { startsAt, endsAt: new Date(startsAt.getTime() + lengthMinutes * 60_000) };
};

/** As long as the longest text Twilio delivers. */
const WORDS_LIMIT = 1600;

/** The customer's words, kept whole. Anything longer says that it was cut, since the end can change the meaning. */
export const customerWords = (message: string): string => {
  const characters = Array.from(message);
  return characters.length <= WORDS_LIMIT ? message : `${characters.slice(0, WORDS_LIMIT).join("")} [cut here: the message had ${characters.length} characters]`;
};

const spoken = (instant: string | Date, timeZone: string): string =>
  new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })
    .format(new Date(instant))
    .replace(/\s?AM$/, "am")
    .replace(/\s?PM$/, "pm");

type VisitRow = { id: string; service: string; starts_at: string; ends_at: string; business_id: string; customers: { phone: string } | null };
type ProposalStatusRow = { status: "pending" | "approved" | "declined" | "expired"; requested_starts_at: string; expires_at: string };

/** What happened to the customer's newest request, read from the proposal's row and never from a model. */
export const proposalSentence = (proposal: ProposalStatusRow, timeZone: string, now: Date): string => {
  const requested = spoken(proposal.requested_starts_at, timeZone);
  const deadline = spoken(proposal.expires_at, timeZone);
  if (proposal.status === "approved") return `Your request to move the visit to ${requested} was approved by a supervisor. See you then.`;
  if (proposal.status === "declined") return `Your request to move the visit to ${requested} was declined by a supervisor, so the visit stays as booked.`;
  if (proposal.status === "expired" || Date.parse(proposal.expires_at) <= now.getTime()) {
    return `Your request to move the visit to ${requested} got no decision by its deadline, ${deadline}, so it was declined and the visit stays as booked.`;
  }
  return `Your request to move the visit to ${requested} is waiting for a supervisor, who has until ${deadline} to decide. If nobody decides by then, the visit stays as booked.`;
};

/** One turn. Returns the reply text. */
export const answerCustomer = async (
  database: SupabaseClient,
  input: { from: string; message: string; timeZone: string; now: Date },
): Promise<string> => {
  const { data: visits, error } = await database
    .from("visits")
    .select("id, service, starts_at, ends_at, business_id, customers!inner(phone)")
    .eq("customers.phone", input.from)
    .neq("status", "cancelled")
    .gt("ends_at", input.now.toISOString())
    .order("starts_at")
    .limit(1);
  if (error) throw new Error(`visits could not be read: ${error.message}`);
  const visit = (visits ?? [])[0] as unknown as VisitRow | undefined;
  if (!visit) return REPLIES.noVisit;

  // "a chimney inspection" in the row, "Your chimney inspection" in a reply.
  const yourVisit = `Your ${visit.service.replace(/^(?:an?|the) /i, "")}`;

  const { data: proposals } = await database
    .from("proposals")
    .select("status, requested_starts_at, expires_at")
    .eq("visit_id", visit.id)
    .order("created_at", { ascending: false })
    .limit(1);
  const latest = (proposals ?? [])[0] as ProposalStatusRow | undefined;
  const booking = `${yourVisit} is booked for ${spoken(visit.starts_at, input.timeZone)}.`;
  const lengthMinutes = (Date.parse(visit.ends_at) - Date.parse(visit.starts_at)) / 60_000;
  const slot = requestedSlot(input.message, input.now, input.timeZone, lengthMinutes);
  if (!slot && latest && /what happened|any news|status|approved|hear back/i.test(input.message)) {
    const sentence = proposalSentence(latest, input.timeZone, input.now);
    // An approved visit may have moved again since.
    const movedSince = latest.status === "approved" && Date.parse(latest.requested_starts_at) !== Date.parse(visit.starts_at);
    return movedSince ? `${sentence.replace(" See you then.", "")} It has moved since. ${booking}` : sentence;
  }
  if (!slot) return `${booking} To move it, tell me one day in the next week and a time, such as Thursday at 2pm.`;
  if (slot.startsAt.getTime() === Date.parse(visit.starts_at)) return `${yourVisit} is already booked for ${spoken(visit.starts_at, input.timeZone)}.`;
  // One past its deadline waits for nobody, so a new request can be filed.
  if (latest?.status === "pending" && Date.parse(latest.expires_at) > input.now.getTime()) {
    const isSameTime = Date.parse(latest.requested_starts_at) === slot.startsAt.getTime();
    return `${isSameTime ? "" : "I can't change a request while a supervisor is looking at it. "}${proposalSentence(latest, input.timeZone, input.now)}`;
  }

  const moved = await database.rpc("visit_reschedule", { p_visit: visit.id, p_starts: slot.startsAt.toISOString(), p_ends: slot.endsAt.toISOString() });
  if (!moved.error) return `Done. ${yourVisit} is now ${spoken(slot.startsAt, input.timeZone)}.`;
  if (moved.error.code !== "VL001") return wasRefused(moved.error.code) ? REPLIES.notMoved : REPLIES.moveNotConfirmed;

  const filed = await database.rpc("proposal_create", {
    p_visit: visit.id,
    p_starts: slot.startsAt.toISOString(),
    p_ends: slot.endsAt.toISOString(),
    p_recommendation: "approve",
    p_evidence: { customer_words: customerWords(input.message), booked_for: spoken(visit.starts_at, input.timeZone), channel: "text message" },
  });
  if (filed.error) return wasRefused(filed.error.code) ? REPLIES.notFiled : REPLIES.filingNotConfirmed;
  const { data: proposal } = await database.from("proposals").select("expires_at").eq("id", filed.data as string).single();
  const deadline = spoken((proposal as { expires_at: string }).expires_at, input.timeZone);
  return `${spoken(slot.startsAt, input.timeZone)} is outside our usual schedule, so I've asked a supervisor, who has until ${deadline} to decide. If nobody decides by then, your visit stays as booked. Ask me what happened any time.`;
};

// What the customer hears when a request fails. Nothing here tells a person
// at the business, so no reply promises that one will follow up.
export const REPLIES = {
  noVisit: "I couldn't find an upcoming visit for this number, so nothing has changed. If you have a visit booked, please contact us, or text from the number you booked with.",
  notMoved: "I couldn't move the visit, so nothing has changed. Please contact us if you still want to move it.",
  moveNotConfirmed: "I couldn't confirm whether the visit moved. Please contact us to check when it is.",
  notFiled: "I couldn't send that request to a supervisor, so nothing has changed. Please contact us if you still want to move the visit.",
  filingNotConfirmed: "I couldn't confirm that your request reached a supervisor. Your visit hasn't moved. Please contact us to check on the request.",
} as const;

/**
 * Whether the database itself refused the call, so it changed nothing. An
 * error with no Postgres code, or one about the connection (class 08 or 57),
 * may mean only that the answer was lost after the change.
 */
const wasRefused = (code: string | undefined): boolean => /^(?!08|57)[0-9A-Z]{5}$/.test(code ?? "");
