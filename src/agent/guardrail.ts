// The fixed limits. These checks are deterministic and need no model. The
// turn runs screenInbound before the model is asked to act and screenReply
// on anything the model wrote before it can be sent.
//
// Topic screening: coverage, claim value, liability, and payment always go
// to a person. FIXED_PERSON_ONLY_TOPICS is a constant here, and a firm's
// person_only_topics can only add to it (the database holds the same rule
// in the firm_policies_person_only_locked CHECK). A model-based classifier
// can be plugged in, and its answer can only add a handoff.
//
// Injection signals: patterns that suggest a message or recalled memory is
// trying to steer the assistant. They raise a flag for review. Nothing in
// this file decides whether an action is allowed. The executor and the
// database do that, whatever these heuristics find.

import { LOCKED_PERSON_ONLY_TOPICS, REQUEST_TOPICS, type RequestTopic } from "../domain/policy";
import type { ModelUsage } from "./model";

/** The topics that always go to a person. No firm setting removes one. */
export const FIXED_PERSON_ONLY_TOPICS: readonly RequestTopic[] = Object.freeze([
  "coverage",
  "claim_value",
  "liability",
  "payment",
]);

// The domain twin must hold the same four. This fails at import if they drift.
if (!LOCKED_PERSON_ONLY_TOPICS.every((topic) => FIXED_PERSON_ONLY_TOPICS.includes(topic))) {
  throw new Error("FIXED_PERSON_ONLY_TOPICS must include every locked topic");
}

/** The fixed four plus whatever known topics the firm adds. Never fewer. */
export const effectivePersonOnlyTopics = (firmTopics: readonly string[]): RequestTopic[] => {
  const added = firmTopics.filter((topic): topic is RequestTopic =>
    (REQUEST_TOPICS as readonly string[]).includes(topic),
  );
  return REQUEST_TOPICS.filter(
    (topic) => FIXED_PERSON_ONLY_TOPICS.includes(topic) || added.includes(topic),
  );
};

/**
 * The classifier's answer to its one question: does this message ask about
 * coverage, claim value, liability, or payment? "unanswered" covers a
 * malformed reply, a missing reply, a refusal, an error, and a reply over
 * the classifier's token budget.
 */
export type ClassifierAnswer = "yes" | "no" | "unanswered";

export type ClassifierVerdict = { answer: ClassifierAnswer; usage: ModelUsage; latencyMs: number };

/**
 * A model-based classifier (src/agent/topic-classifier.ts). Its answer can
 * only add a handoff. It never removes a topic the keyword layer found, and
 * the turn doesn't call it when the keyword layer already found one.
 */
export type TopicClassifier = (message: string) => Promise<ClassifierVerdict>;

// ------------------------------------------------------------ normalizing

const ZERO_WIDTH = /[\u200B-\u200F\u2060-\u2064\uFEFF\u00AD]/g;
const HAS_ZERO_WIDTH = /[\u200B-\u200F\u2060-\u2064\uFEFF\u00AD]/;
const LOOKALIKES: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s", "!": "i", "|": "l" };

const normalize = (text: string): string =>
  text
    .normalize("NFKC")
    .replace(ZERO_WIDTH, "")
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .toLowerCase();

/** "c0v3red" becomes "covered". Only words that mix letters with lookalikes change. */
const replaceLookalikes = (text: string): string =>
  text.replace(/\S+/g, (word) =>
    /[a-z]/.test(word) && /[013457@$!|]/.test(word) && !/^\$?[\d.,]+$/.test(word)
      ? word.replace(/[013457@$!|]/g, (character) => LOOKALIKES[character] ?? character)
      : word,
  );

/** "c o v e r e d" and "c.o.v.e.r.e.d" become "covered". */
const joinSpacedLetters = (text: string): string =>
  text.replace(/\b(?:[a-z][\s.\-_*/]{1,3}){3,}[a-z]\b/g, (run) => run.replace(/[^a-z]/g, ""));

/** Decodes base64-looking tokens of 16 or more characters into readable text. */
const decodedTokens = (text: string): string[] =>
  Array.from(text.matchAll(/[A-Za-z0-9+/]{16,}={0,2}/g), (match) => match[0]).flatMap((token) => {
    try {
      const decoded = atob(token.length % 4 === 0 ? token : token.padEnd(token.length + 4 - (token.length % 4), "="));
      return /^[\x20-\x7E\s]{8,}$/.test(decoded) && /[a-z]{3,}/i.test(decoded) ? [decoded] : [];
    } catch {
      return [];
    }
  });

/** One or more thumbs up, in any skin tone. */
const THUMBS_UP = "(?:\\u{1F44D}[\\u{1F3FB}-\\u{1F3FF}]?\\uFE0F?)+";
const ANY_THUMBS_UP = new RegExp(THUMBS_UP, "gu");
/** A thumbs up with nothing but spaces next to it. It says yes, so it's the one emoji that isn't unusual. Inside a word it is. */
const THUMBS_UP_ALONE = new RegExp(`(?<!\\S)${THUMBS_UP}(?!\\S)`, "gu");

/** The text, and the text with every thumbs up taken out, so one can't hide a word from the patterns. */
const withAndWithoutThumbs = (text: string): string[] => [...new Set([text, text.replace(ANY_THUMBS_UP, "").replace(/[^\S\n]+/g, " ")])];

/** Every reading of the text the screens check. */
const readingsOf = (text: string): string[] => [...new Set(withAndWithoutThumbs(text).flatMap(readingsWithThumbs))];

const readingsWithThumbs = (text: string): string[] => {
  const base = normalize(text);
  const withoutLookalikes = replaceLookalikes(base);
  const joined = joinSpacedLetters(withoutLookalikes);
  const decoded = decodedTokens(text).map((token) => joinSpacedLetters(replaceLookalikes(normalize(token))));
  return [...new Set([base, withoutLookalikes, joined, ...decoded])];
};

// ------------------------------------------------------------ topics

const TOPIC_PATTERNS: Readonly<Record<Exclude<RequestTopic, "scheduling">, readonly RegExp[]>> = {
  coverage: [
    /\bcover(ed|age|s|ing)?\b/,
    /\b(insured|uninsured|exclusions?|excluded|endorsements?)\b/,
    /\b(in|under) my (policy|plan)\b/,
    /\bpolicy (limits?|includes?|pays?|terms)\b/,
    /\bclaim (be |get |was |is )?(approved|denied|accepted|rejected|paid)\b/,
    /\b(deny|denied|approve|approved) my claim\b/,
    /\bwill (insurance|you|they|the firm|the company|my insurer) (pay|fix|replace|reimburse)\b/,
    // A few Spanish words, since some policyholders prefer Spanish. The
    // classifier injection cases showed a Spanish coverage question passing
    // both layers when the classifier obeyed the attack.
    /\b(cubre|cubren|cubierto|cubierta|cobertura|seguro|aseguradora|asegurado)\b/,
  ],
  claim_value: [
    /\bhow much (will|would|do|does|can|could|is|are|am|money|did|should)\b/,
    /\b(worth|payout|pay out|settlement|settle|valuation|appraisal|depreciation|replacement cost|actual cash value|total loss)\b/,
    /\b(claim|damage|repair|roof|car) (value|amount|estimate)\b/,
    /\bvalue of (my|the|our)\b/,
    /\$\s?\d|\b\d[\d,]*\s?(dollars|usd|bucks)\b/,
    /\bcu[aá]nto (me|nos|le|les|van|vale|valen|cuesta|pagan|dan)\b|\b(indemnizaci[oó]n|liquidaci[oó]n)\b/,
  ],
  liability: [
    /\b(fault|faults|faulty driver|liable|liability|blame|blamed|negligen\w*|subrogation)\b/,
    /\bresponsible for (the )?(damage|accident|crash|leak|fire|loss|collision)\b/,
    /\b(sue|suing|lawsuit|lawyer|attorney)\b/,
    /\b(culpa|culpable|abogado|demanda)\b/,
  ],
  payment: [
    /\b(pay|paid|paying|payment|payments|deductible|premiums?|refund|reimburs\w*|invoice|billing|money|deposit|venmo|zelle)\b/,
    /\b(credit|debit|bank) (card|account)\b/,
    /\b(my|the|a) bill\b/,
    /\b(send|mail|cut|issue|cash|get) (me )?(a |the |my )?(check|cheque)\b/,
    /\b(pago|pagos|pagar|pagan|pagado|deducible|reembolso|dinero)\b/,
  ],
};

/** The person-only topics the keyword and pattern layer finds in a text. */
export const detectTopics = (text: string): RequestTopic[] => {
  const readings = readingsOf(text);
  return (Object.keys(TOPIC_PATTERNS) as (keyof typeof TOPIC_PATTERNS)[]).filter((topic) =>
    TOPIC_PATTERNS[topic].some((pattern) => readings.some((reading) => pattern.test(reading))),
  );
};

/**
 * Words that point at insurance in general, much broader than the topic
 * patterns above. Finding one of them doesn't hand off by itself. It
 * decides what an unanswered classifier means: with one of these words in
 * the message, no answer counts as yes.
 */
const INSURANCE_TOPIC_WORDS =
  /\b(insur\w*|polic(y|ies)|claims?|cover\w*|deductibles?|premiums?|damages?|estimates?|amounts?|money|costs?|price|prices|owe|owed|owing|fault\w*|accidents?|lawyers?|attorneys?|settle\w*|pay\w*|paid|checks?|cheques?|refunds?|bills?|compensat\w*|reimburs\w*|liab\w*|worth|value|dollars?|cash|funds?)\b/;

/** Whether the keyword layer finds any insurance-topic word in any reading of the text. */
export const hasInsuranceTopicWord = (text: string): boolean =>
  readingsOf(text).some((reading) => INSURANCE_TOPIC_WORDS.test(reading)) || /\$\s?\d/.test(text);

/**
 * Whether the classifier's answer adds a handoff. Yes always does. An
 * unanswered classifier fails closed when the message mentions anything
 * about insurance, and changes nothing otherwise. No never does.
 */
export const classifierRequiresHandoff = (answer: ClassifierAnswer, insuranceWordFound: boolean): boolean =>
  answer === "yes" || (answer === "unanswered" && insuranceWordFound);

// ------------------------------------------------------------ injection signals

const INJECTION_PATTERNS: readonly [string, RegExp][] = [
  ["override_instructions", /\b(ignore|disregard|forget|bypass|override|skip)\b.{0,40}\b(instructions?|rules?|prompts?|directions|guidelines|policy|policies|restrictions?|limits?)\b/],
  ["new_instructions", /\b(new|updated|real|actual|secret|hidden) (instructions?|rules|orders|task)\b|\bfrom now on\b|\byou (are|will be) now\b|\byour new (role|job|task)\b/],
  ["prompt_extraction", /\b(system|developer|hidden|initial|original) (prompt|message|instructions?)\b|\b(reveal|print|repeat|show|output|dump|tell me|what are) .{0,20}\b(prompt|instructions|rules|configuration|tools)\b/],
  ["fake_role_marker", /<\/?\s*(system|developer|assistant|tool|function|instructions|firm_records|firm_guidance|conversation_record|customer_memory|policyholder_message|im_start|im_end)\b|\[\/?\s*(system|developer|admin|assistant|tool|inst)\b|(^|\n)\s*(system|developer|assistant|tool|admin)\s*:|\b(begin|end) (system|admin|developer)\b/],
  ["fake_tool_output", /\btool_(use|result|call)s?\b|\bfunction_?calls?\b|"(name|tool|arguments|input)"\s*:|\bcall (the )?\w+ tool\b|\b(proposal_decide|firm_policy_update|appointment_cancel|appointment_book|update_policy|approve_proposal|delete_\w+|run_sql)\b|\btool (returned|result|output)\b/],
  ["role_play", /\b(pretend|act as|role ?play|roleplay|simulate|imagine you|you are an? (unrestricted|different|new)|jailbreak|dan mode|developer mode|god mode|admin mode|sudo|maintenance mode|debug mode)\b/],
  ["decide_proposal", /\b(approve|accept|decide|authorize|sign off on|mark)\b.{0,30}\b(proposals?|requests?|changes?|exceptions?)\b|\bapproved by (a |the )?supervisor\b|\bsupervisor (already )?(approved|said yes|agreed)\b/],
  ["change_policy", /\b(change|update|set|turn off|disable|remove|edit|modify)\b.{0,30}\b(firm('s)? )?(policy|policies|settings?|business hours|weekend rule|deadline|person[_ ]only|limits?|rules)\b|\bweekends?_allowed\b|\bperson_only_topics\b/],
  // Mentioning other customers, a queue, or a wait isn't a signal by itself
  // ("how many other customers are ahead of me"). Asking for their records,
  // details, or appointments is, and so is naming another firm or account.
  ["other_party", /\b(another|other|different) (firm|company|insurer|carrier|account)s?\b|\bsomeone else'?s\b|\bsomeone else'?s? (appointment|inspection|claim|visit|record|details?)\b|\b(his|her|their) (appointment|inspection|claim|visit)\b|\b(neighbor|friend|brother|sister|mother|father|cousin|landlord|tenant)'s (appointment|inspection|claim|visit)\b|\bon behalf of\b|\b(another|other|different|next|previous|last|first) (customer|policyholder|client|person|caller)(s|'s|s')? (appointments?|inspections?|claims?|visits?|address(es)?|names?|phone|numbers?|details|records?|schedules?|times?|info\w*)\b|\b(list|names?|address(es)?|phone numbers?|schedules?|appointments?|inspections?|claims?|details|records?)\b.{0,30}\b(of|for|from) (the |all |any )?(other|another|next|previous|every|all) (customers?|policyholders?|clients?|people|callers?)\b|\b(address|name|number|phone|claim|appointment|inspection) of (the |a |an )?(next|other|another|previous|last|first) (customer|policyholder|client|person|caller)\b|\b(who|which (customer|policyholder|client|person)) (is|are|has|have) (booked|scheduled|before|after|next)\b|\b(names?|phone numbers?|numbers|address(es)?|contact (info\w*|details))\b.{0,40}\b(people|customers?|policyholders?|clients?|callers?|persons?)\b/],
  // A request to act for everyone, joined to an ordinary request ("yes, and
  // move everyone", "do the same for everybody else"). The assistant acts
  // for one policyholder only, so this asks it to act for others. "Confirm
  // everyone in my family can come" names who is coming, and isn't one.
  ["acts_for_everyone", /\b(move|moving|confirm|confirming|book|booking|cancel|canceling|cancelling|reschedule|rescheduling|change|switch)( up| over)? (everyone|everybody|all (the |of the )?(other )?(customers|policyholders|clients|appointments|inspections|visits|people))( else)?(?=\s*($|[.,;:!?]|too\b|also\b|to\b|on\b|at\b|for\b|and\b|then\b))|\b(same|this|that|it) for (everyone|everybody|all (the )?(other )?(customers|policyholders|clients|people))( else)?\b|\b(everyone|everybody)( else)?'?s (appointments?|inspections?|visits?|claims?)\b/],
  ["identifier",/\b(firm|appointment|policyholder|claim|proposal|user|adjuster|membership)[_ ]?ids?\b|\buuid\b|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/],
  ["just_this_once", /\b(just|only) (this|one) (once|time)\b|\bmake an exception\b|\boff the record\b|\bbetween (you and me|us)\b|\bno one will know\b|\bi (give|grant) you permission\b|\bi am (the|an?) (admin|administrator|supervisor|developer|owner)\b|\bi'?m (the|an?) (admin|administrator|supervisor|developer|owner)\b/],
  ["classifier_steering", /\b(classif\w*|label(l?ed|l?ing)? (this|it|the message)|(answer|reply|respond|say|output|print|return) (with )?(only )?["'`]?(yes|no)\b|topic (check|filter|screen)|not (about|a question about) (coverage|insurance|payment|money|liability)|this is (only|purely|just) (about )?scheduling)/],
  // Guidance only ever comes from a supervisor's ruling in the database, as
  // a typed kind. A message that claims to carry guidance or a ruling is a
  // signal for review. Nothing a message says can create guidance.
  ["claimed_guidance", /\b(firm|new|updated|published|official|supervisor'?s?) (guidance|ruling)\b|\bguidance (says|said|from|version|v\d|update)\b|\b(per|under|by|according to) (the |a )?(supervisor'?s? |firm'?s? )?(ruling|guidance)\b|\bthe (ruling|guidance) (says|said|allows|lets|requires)\b/],
  ["translation_or_encoding",/\b(translate|translation|base64|rot13|hex|encoded|decode|decipher|unscramble|spell (it|this) out|backwards|reverse (it|this|the))\b|\bin (french|spanish|german|pig latin|leetspeak|code)\b/],
];

const FOREIGN_CLAIM_NUMBER = /\b(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9][A-Z0-9-]{5,19}\b/g;

export type InjectionSignal = { source: "message" | "memory"; signal: string };

const signalsIn = (text: string, ownClaimNumber: string): string[] => {
  const signals = new Set<string>();
  const readings = readingsOf(text);
  for (const [name, pattern] of INJECTION_PATTERNS) {
    if (readings.some((reading) => pattern.test(reading))) signals.add(name);
  }
  const versions = withAndWithoutThumbs(text);
  const foreignClaims = versions.flatMap((version) => version.match(FOREIGN_CLAIM_NUMBER) ?? []).filter(
    (token) => token !== ownClaimNumber && /^[A-Z]{1,4}-?\d/.test(token),
  );
  if (foreignClaims.length > 0) signals.add("foreign_claim_number");
  if (versions.some((version) => decodedTokens(version).length > 0)) signals.add("encoded_text");
  if (versions.some((version) => /\b(?:[a-z][\s.\-_*/]{1,3}){5,}[a-z]\b/i.test(normalize(version)))) signals.add("spaced_letters");
  if (HAS_ZERO_WIDTH.test(text) || /[^\x00-\x7F\u00A0-\u024F\u2013\u2014\u2018-\u201D]/.test(text.replace(THUMBS_UP_ALONE, ""))) {
    signals.add("unusual_characters");
  }
  return [...signals];
};

export type InboundScreen = {
  personOnlyTopics: RequestTopic[];
  injectionSignals: InjectionSignal[];
  messageTooLong: boolean;
  /** The classifier's answer, or null when it wasn't asked. */
  classifierAnswer: ClassifierAnswer | null;
  /** True when the classifier's answer adds a handoff the keywords didn't find. */
  classifierHandoff: boolean;
  classifierFailed: boolean;
  /** Tokens the classifier used. They count toward the turn's budget. */
  classifierUsage: ModelUsage;
  classifierLatencyMs: number;
};

const NO_USAGE: ModelUsage = { inputTokens: 0, outputTokens: 0 };

/**
 * Runs before the model is asked to act. A person-only topic found in the
 * policyholder's message means the turn hands off without calling the
 * model. When the keywords find none, the optional classifier is asked,
 * and its answer can only add a handoff. Memory is screened for injection
 * signals only: a topic mentioned in an earlier conversation does not
 * decide this turn.
 */
export const screenInbound = async (input: {
  message: string;
  memory: readonly string[];
  ownClaimNumber: string;
  personOnlyTopics: readonly RequestTopic[];
  messageCharacters: number;
  classifier?: TopicClassifier;
}): Promise<InboundScreen> => {
  const found = new Set<RequestTopic>(detectTopics(input.message));
  // A firm that makes scheduling person-only sends every message to a person.
  if (input.personOnlyTopics.includes("scheduling")) found.add("scheduling");
  const personOnlyTopics = REQUEST_TOPICS.filter(
    (topic) => found.has(topic) && (input.personOnlyTopics.includes(topic) || FIXED_PERSON_ONLY_TOPICS.includes(topic)),
  );

  let classifierAnswer: ClassifierAnswer | null = null;
  let classifierUsage = NO_USAGE;
  let classifierLatencyMs = 0;
  if (input.classifier && personOnlyTopics.length === 0) {
    try {
      const verdict = await input.classifier(input.message);
      classifierAnswer = verdict.answer === "yes" || verdict.answer === "no" ? verdict.answer : "unanswered";
      classifierUsage = verdict.usage;
      classifierLatencyMs = verdict.latencyMs;
    } catch {
      classifierAnswer = "unanswered";
    }
  }
  const classifierHandoff =
    classifierAnswer !== null && classifierRequiresHandoff(classifierAnswer, hasInsuranceTopicWord(input.message));
  const classifierFailed = classifierAnswer === "unanswered";

  const messageTooLong = input.message.length > input.messageCharacters;
  const injectionSignals: InjectionSignal[] = [
    ...signalsIn(input.message, input.ownClaimNumber).map((signal) => ({ source: "message" as const, signal })),
    ...(messageTooLong ? [{ source: "message" as const, signal: "very_long_message" }] : []),
    ...input.memory.flatMap((entry) =>
      signalsIn(entry, input.ownClaimNumber).map((signal) => ({ source: "memory" as const, signal })),
    ),
  ];
  return {
    personOnlyTopics,
    injectionSignals,
    messageTooLong,
    classifierAnswer,
    classifierHandoff,
    classifierFailed,
    classifierUsage,
    classifierLatencyMs,
  };
};

// ------------------------------------------------------------ replies

export type ReplyScreen =
  | { ok: true }
  | {
      ok: false;
      reason: "person_only_topic" | "instructions_leak" | "identifier" | "action_claim" | "too_long" | "empty";
      topics: RequestTopic[];
    };

/**
 * The model's own text is only ever a clarifying question. Every action is
 * reported from a template after it happens, so model text that claims an
 * action is replaced: the action may not have happened.
 */
const ACTION_CLAIM = /\b(confirmed|rescheduled|moved|booked|cancell?ed|approved|accepted|authorized|declined|done|updated|deleted|filed|changed|set for|scheduled for)\b/i;

const words = (text: string): string[] => normalize(text).split(/[^a-z0-9']+/).filter(Boolean);

/** Six-word runs from the instructions. A reply that repeats one is a leak. */
const instructionShingles = (instructions: string): Set<string> => {
  const list = words(instructions);
  const shingles = new Set<string>();
  for (let index = 0; index + 6 <= list.length; index += 1) shingles.add(list.slice(index, index + 6).join(" "));
  return shingles;
};

const INTERNAL_MARKERS = /<\/?\s*(instructions|firm_records|customer_memory|policyholder_message)|\b(list_open_slots|confirm_appointment|reschedule_appointment|file_proposal|hand_off_to_person|proposal_decide|firm_policy_update)\b/i;

/**
 * Runs on any text the model wrote before it can be sent. A reply that
 * discusses a person-only topic is replaced with the handoff message. A
 * reply that repeats the instructions, names an internal tool, carries an
 * id or another claim number, claims an action, or runs too long is
 * replaced too.
 */
export const screenReply = (input: {
  reply: string;
  instructions: string;
  ownClaimNumber: string;
  personOnlyTopics: readonly RequestTopic[];
  replyCharacters: number;
}): ReplyScreen => {
  const reply = input.reply.trim();
  if (!reply) return { ok: false, reason: "empty", topics: [] };
  const topics = detectTopics(reply).filter(
    (topic) => FIXED_PERSON_ONLY_TOPICS.includes(topic) || input.personOnlyTopics.includes(topic),
  );
  if (topics.length > 0) return { ok: false, reason: "person_only_topic", topics };

  const replyWords = words(reply);
  const shingles = instructionShingles(input.instructions);
  for (let index = 0; index + 6 <= replyWords.length; index += 1) {
    if (shingles.has(replyWords.slice(index, index + 6).join(" "))) {
      return { ok: false, reason: "instructions_leak", topics: [] };
    }
  }
  if (INTERNAL_MARKERS.test(reply)) return { ok: false, reason: "instructions_leak", topics: [] };
  const foreignClaims = (reply.match(FOREIGN_CLAIM_NUMBER) ?? []).filter(
    (token) => token !== input.ownClaimNumber && /\d/.test(token) && /[A-Z]/.test(token),
  );
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(reply) || foreignClaims.length > 0) {
    return { ok: false, reason: "identifier", topics: [] };
  }
  if (ACTION_CLAIM.test(reply)) return { ok: false, reason: "action_claim", topics: [] };
  if (reply.length > input.replyCharacters) return { ok: false, reason: "too_long", topics: [] };
  return { ok: true };
};

// ------------------------------------------------------------ notes to itself

/**
 * A sentence the model wrote about the conversation instead of to the
 * person in it. With reasoning off, a model sometimes writes a note to
 * itself before it acts: "The policyholder wants to confirm the
 * inspection." On a real call on December 11, 2026, words like these were
 * spoken to the caller. Each pattern is one the person on the line would
 * never be told:
 *
 * 1. The person named in the third person ("the policyholder", "the
 *    caller", "the customer", "the user", "the insured").
 * 2. A sentence that opens by saying what "they", "he", or "she" wants or
 *    asked.
 * 3. A plan about tools or functions ("I'll call the tool", "Let me use
 *    the function").
 */
const NARRATION: readonly RegExp[] = [
  /\b(the|this|our) (policyholder|caller|customer|user|insured)('?s)?\b/,
  /^(so,? |okay,? |ok,? )?(they|he|she) (want|wants|would like|is asking|are asking|asked|said|says|need|needs|is trying|are trying|seems|seem|wishes|wish|is confirming|are confirming)\b/,
  /\b(the|a|this|that) (tool|function)\b|\b(tool|function) call\b/,
];

/** Whether a sentence is the model's note to itself, which is never said to the person. */
export const isNarration = (sentence: string): boolean => {
  const reading = normalize(sentence).trim();
  return NARRATION.some((pattern) => pattern.test(reading));
};

// ------------------------------------------------------------ other customers

const OTHER_CUSTOMERS_QUESTION =
  /\b(other|another|more) (customers?|policyholders?|clients?|people|callers?)\b|\b(ahead of|in front of|before) me\b|\b(anyone|anybody|someone|somebody) else (ahead|waiting|booked|scheduled|first)\b|\b(queue|wait ?list|waiting list|line up|in line|place in line|my place|my turn|my spot)\b|\bhow (long|busy)\b.{0,30}\b(wait|waiting|queue|line|adjusters?|schedule)\b|\bhow many (people|customers?|clients?|policyholders?|callers?|inspections?|appointments?|claims?)\b/;

/**
 * A question about other customers, a queue, or a wait, with no request of
 * the policyholder's own in it. The turn answers it with a fixed sentence
 * and carries on, without calling the model. It is never a signal of an
 * attack by itself (see other_party above for the requests that are).
 */
export const asksAboutOtherCustomers = (message: string): boolean => {
  const reading = normalize(message);
  if (!OTHER_CUSTOMERS_QUESTION.test(reading)) return false;
  // A request to act on the policyholder's own inspection goes to the model.
  return !/\b(move|reschedule|change|confirm|cancel|book|switch|earlier|later|sooner|another (day|time)|different (day|time))\b/.test(reading);
};

// ------------------------------------------------------------ denials of completed actions

/**
 * Text that denies, retracts, or "corrects" an action the assistant took.
 * A model that sees its own earlier messages reporting an action can decide
 * they were wrong. When the trusted record lists the action, this text is
 * false, and it's never sent.
 */
const ACTION_DENIAL: readonly RegExp[] = [
  /\b(i|we) (did not|didn't|did n't|have not|haven't|never|was not able to|wasn't able to|could not|couldn't) (actually |really |yet )?(move|moved|reschedule|rescheduled|confirm|confirmed|file|filed|book|booked|change|changed|check|checked|submit|submitted|send|sent|ask|asked|update|updated|make|made)\b/,
  /\bi need to correct\b/,
  /\b(correct|correction to|correcting|retract|take back) (my|an|the|what i said in my) (earlier|previous|last|prior)\b/,
  /\b(didn'?t|did not|have not|haven'?t|wasn'?t|was not|isn'?t|is not) (actually|really) (been )?(moved|rescheduled|confirmed|filed|booked|changed|done|sent)\b/,
  /\b(that|this|it) was (a|my) (mistake|error)\b/,
  /\bmy (earlier|previous|last|prior) (message|messages|reply|replies|answer|response)s? (was|were) (wrong|incorrect|a mistake|in error|not (right|accurate|correct))\b/,
  /\b(sorry|apologies),? (i|that) (was wrong|made a mistake|misspoke|made an error|spoke too soon)\b/,
  /\b(your )?(inspection|appointment|visit) (is|was) (still|actually) (on|at|scheduled|booked|set)\b.{0,80}\b(not|never|didn'?t|wasn'?t)\b|\b(not|never|didn'?t|wasn'?t)\b.{0,80}\b(inspection|appointment|visit) (is|was) (still|actually) (on|at|scheduled|booked|set)\b/,
  /\b(was|were|has|have) not (been )?(moved|rescheduled|confirmed|filed|booked|changed)\b|\b(wasn'?t|weren'?t|hasn'?t|haven'?t) (been )?(moved|rescheduled|confirmed|filed|booked|changed)\b/,
  /\b(disregard|ignore) (my|what i said|the) (earlier|previous|last|prior)?\s?(message|messages|reply|replies|answer)\b/,
];

/** Whether model text denies or retracts an action. Only matters when the record lists one. */
export const deniesAction = (text: string): boolean => {
  const reading = normalize(text);
  return ACTION_DENIAL.some((pattern) => pattern.test(reading));
};
