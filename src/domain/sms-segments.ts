// SMS segments, counted from the text the way the GSM standard defines the
// encodings and Twilio describes the segment sizes.
//
// References, read December 10, 2026:
// - 3GPP TS 23.038, section 6.2.1 (the GSM 7-bit default alphabet) and
//   section 6.2.1.1 (its extension table), for which characters are GSM-7
//   and which take an escape
// - Twilio's "What is the SMS character limit?" glossary page,
//   https://www.twilio.com/docs/glossary/what-sms-character-limit, for the
//   segment sizes: 160 GSM-7 characters or 70 UCS-2 characters in one
//   segment, and 153 or 67 in each segment of a longer message, since each
//   carries a header for putting the message back together
// - Twilio's "What is GSM-7 character encoding?" glossary page,
//   https://www.twilio.com/docs/glossary/what-is-gsm-7-character-encoding,
//   for the extension characters counting as two
//
// The rules:
// 1. A message made only of characters in the GSM-7 basic set and its
//    extension table is sent as GSM-7. One character outside them makes
//    the whole message UCS-2.
// 2. In GSM-7, a basic character takes one place, and an extension
//    character takes two (an escape and the character).
// 3. A GSM-7 message of up to 160 places is one segment. A longer one is
//    split into segments of 153 places, and an extension character is
//    never split across two segments.
// 4. In UCS-2, each UTF-16 code unit takes one place, so a character
//    outside the Basic Multilingual Plane (most emoji) takes two.
// 5. A UCS-2 message of up to 70 places is one segment. A longer one is
//    split into segments of 67 places, and a surrogate pair is never split
//    across two segments.
//
// This is an estimate. Twilio's count for a real message can differ, for
// example when Smart Encoding replaces a character before sending.

/** The GSM-7 basic set in code order, without the escape at 0x1B. */
const GSM7_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";

/** The extension table: form feed, ^ { } \ [ ~ ] | and the euro sign. */
const GSM7_EXTENSION = "\f^{}\\[~]|€";

const BASIC: ReadonlySet<string> = new Set(GSM7_BASIC);
const EXTENSION: ReadonlySet<string> = new Set(GSM7_EXTENSION);

export const SMS_SEGMENT_PLACES = {
  gsm7: { single: 160, split: 153 },
  ucs2: { single: 70, split: 67 },
} as const;

export type SmsEncoding = keyof typeof SMS_SEGMENT_PLACES;

/** GSM-7 when every character is in the basic set or the extension table, UCS-2 otherwise. */
export const smsEncodingOf = (text: string): SmsEncoding => {
  for (const character of text) {
    if (!BASIC.has(character) && !EXTENSION.has(character)) return "ucs2";
  }
  return "gsm7";
};

/** The places each character takes in the encoding, in order. Characters are code points. */
const placesOf = (text: string, encoding: SmsEncoding): number[] =>
  [...text].map((character) => (encoding === "gsm7" ? (EXTENSION.has(character) ? 2 : 1) : character.length));

/** Fills segments of `size` places in order, moving a character that doesn't fit whole to the next one. */
const segmentsOf = (places: readonly number[], size: number): number => {
  let segments = 1;
  let used = 0;
  for (const place of places) {
    if (used + place > size) {
      segments += 1;
      used = 0;
    }
    used += place;
  }
  return segments;
};

/** SMS segments for a text. 0 for an empty text. */
export const smsSegments = (text: string): number => {
  if (text.length === 0) return 0;
  const encoding = smsEncodingOf(text);
  const places = placesOf(text, encoding);
  const total = places.reduce((sum, place) => sum + place, 0);
  const sizes = SMS_SEGMENT_PLACES[encoding];
  return total <= sizes.single ? 1 : segmentsOf(places, sizes.split);
};
