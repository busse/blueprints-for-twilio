// Someone says that the customer has died. The call says it's sorry, places
// no more tries about this visit, and says nothing about the visit itself.
// No model decides it. Like "stop calling me", it's read from each message
// as it arrives, at any point in the call (call-session.ts).
//
// It has to be about the customer: their name, "she", "he", or, before
// anyone has confirmed who they are, "my wife". "My phone died" and "the
// battery is dead" aren't. The phrases are a fixed list, in English.

import { spokenNumber } from "./call-back";
import { givesOwnName, wordsOf } from "./identity-check";

const RELATIVE = "(?:wife|husband|spouse|partner|mother|mom|mum|father|dad|son|daughter|brother|sister|aunt|uncle|grandmother|grandfather|grandma|grandpa|cousin|friend)";
const MONTH = "(?:january|february|march|april|may|june|july|august|september|october|november|december)";
const WHEN = `(?:last (?:week|month|year|night|spring|summer|fall|autumn|winter|${MONTH})|this (?:week|month|year|morning|spring|summer|fall|autumn|winter)|yesterday|recently|suddenly|in ${MONTH}|in the (?:spring|summer|fall|autumn|winter|hospital)|to (?:cancer|covid)|(?:\\w+ )?(?:a |few |couple of )*(?:days?|weeks?|months?|years?) ago)`;
const LEAD = "(?: (?:is|was|has|had|have|just|sadly|unfortunately|actually|recently|already|very|suddenly))*";
/** Not "dead tired", "died laughing", or "passed on the message". */
const HAS_DIED = `(?:died(?! laughing)|dead(?! (?:tired|asleep|set|serious|sure|on|wrong|right))|deceased|(?:passed|past) away|passed on(?! (?:the|your|my|a|that|it|this)\\b)|passed(?= ${WHEN}|$)|(?:no longer|not|isn't) (?:with us(?= anymore| any more)|alive|living)|no longer with us|my late ${RELATIVE})`;
const PET = "(?:dog|cat|pet|puppy|kitten|horse|bird|fish)";

/**
 * Whether a message says that the customer has died. Once they've confirmed
 * who they are, "my husband passed away" is about someone else.
 */
export const saysCustomerDied = (text: string, customerName: string, isConfirmed: boolean): boolean => {
  const name = `(?:${wordsOf(customerName).join("|")})`;
  const isCustomerSpeaking = isConfirmed || givesOwnName(text, customerName);
  const them = `(?:she|he|${name}(?: ${name})*${isCustomerSpeaking ? "" : `|my (?:late )?${RELATIVE}`})`;
  const died = new RegExp(`(?<!\\b(?:if|unless|thought|think|wish) )\\b${them}(?:'s)?${LEAD} ${HAS_DIED}(?![\\w'])`);
  const lost = new RegExp(`\\bwe(?:'ve)?(?: just| have| recently| sadly)* lost (?:her|him|${name}(?: ${name})*)(?: ${WHEN})?$|\\bi(?:'ve)?(?: just| have| recently| sadly)* lost (?:her|him|${name}(?: ${name})*) ${WHEN}$`);
  const late = new RegExp(`\\bmy late ${RELATIVE}\\b`);
  const sentences = [...text.matchAll(/[^.!?;\n]+[.!?;\n]*/g)].map(([sentence]) => sentence).filter((sentence) => !sentence.trimEnd().endsWith("?")).map((sentence) => wordsOf(sentence).join(" "));
  // "My husband did that. He died last year": "he" is the husband. "She was my wife" isn't about another.
  const another = isCustomerSpeaking ? `(?:${PET}|(?:late )?${RELATIVE})` : PET;
  const isAboutAnother = new RegExp(`(?<!\\b(?:is|was|she's|he's) )\\b(?:my|our) ${another}\\b`).test(wordsOf(text).join(" "));
  const byName = new RegExp(`\\b${name}(?:'s)?${LEAD} ${HAS_DIED}`);
  return sentences.some((sentence) => {
    if (isAboutAnother) return byName.test(sentence) && died.test(sentence);
    return died.test(sentence) || sentence.split(/ (?:and|but|because|so) /).some((part) => lost.test(part)) || (!isCustomerSpeaking && late.test(sentence));
  });
};

/** Said once, and then the call ends. It names no visit. Without a record of it, nothing stops the next try, so it makes no promise. */
export const condolences = (callBackNumber: string, isKept: boolean): string =>
  `I'm very sorry for your loss. ${isKept ? "We won't call again about this visit. " : ""}You can reach us at ${spokenNumber(callBackNumber)}. Goodbye.`;
