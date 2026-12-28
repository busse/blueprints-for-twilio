// SMS segment counting, one test per rule in src/domain/sms-segments.ts.
import { describe, expect, it } from "vitest";

import { estimateSegments } from "../../blueprints/per-conversation-receipts/src/meter";
import { messageSegments } from "../../src/agent/turn";
import { smsEncodingOf, smsSegments } from "../../src/domain/sms-segments";

const repeat = (text: string, times: number): string => text.repeat(times);

describe("the encoding", () => {
  it("is GSM-7 for the basic set, accented letters in it, line breaks, and the extension table", () => {
    expect(smsEncodingOf("Your inspection is at 10:00am. Reply 1 to confirm.")).toBe("gsm7");
    expect(smsEncodingOf("Café Ñu, Øresund, Ægir, ß, ¿Qué? ¡Sì! £5 ¥5 §2 ¤ à ò")).toBe("gsm7");
    expect(smsEncodingOf("ΔΦΓΛΩΠΨΣΘΞ")).toBe("gsm7");
    expect(smsEncodingOf("line one\r\nline two")).toBe("gsm7");
    expect(smsEncodingOf("{}[]~|^\\€\f")).toBe("gsm7");
  });

  it("is UCS-2 when any one character is outside GSM-7", () => {
    expect(smsEncodingOf("Thanks `see you`")).toBe("ucs2");
    expect(smsEncodingOf("Garçon")).toBe("ucs2");
    expect(smsEncodingOf("Más tarde")).toBe("ucs2");
    expect(smsEncodingOf("It’s confirmed")).toBe("ucs2");
    expect(smsEncodingOf("Thanks 👍")).toBe("ucs2");
  });
});

describe("GSM-7 segments", () => {
  it("fits 160 places in one segment and splits longer text into segments of 153", () => {
    expect(smsSegments(repeat("a", 160))).toBe(1);
    expect(smsSegments(repeat("a", 161))).toBe(2);
    expect(smsSegments(repeat("a", 306))).toBe(2);
    expect(smsSegments(repeat("a", 307))).toBe(3);
  });

  it("counts an accented letter in the basic set once", () => {
    expect(smsSegments(repeat("é", 160))).toBe(1);
    expect(smsSegments(repeat("é", 161))).toBe(2);
  });

  it("counts an extension character as two places", () => {
    expect(smsSegments(repeat("{", 80))).toBe(1);
    expect(smsSegments(repeat("€", 81))).toBe(2);
    expect(smsSegments(`${repeat("a", 159)}\f`)).toBe(2);
  });

  it("never splits an extension character across two segments", () => {
    // 306 places, which would fit two segments of 153 if the escape and its
    // character could be split. The pair moves whole to the second segment.
    expect(smsSegments(`${repeat("a", 152)}[${repeat("a", 152)}`)).toBe(3);
    expect(smsSegments(`${repeat("a", 151)}[${repeat("a", 153)}`)).toBe(2);
  });
});

describe("UCS-2 segments", () => {
  it("makes the whole message UCS-2 for one character outside GSM-7", () => {
    expect(smsSegments(`${repeat("a", 69)}ç`)).toBe(1);
    expect(smsSegments(`${repeat("a", 70)}ç`)).toBe(2);
    expect(smsSegments(`${repeat("a", 139)}\``)).toBe(3);
  });

  it("fits 70 code units in one segment and splits longer text into segments of 67", () => {
    expect(smsSegments(repeat("á", 70))).toBe(1);
    expect(smsSegments(repeat("á", 71))).toBe(2);
    expect(smsSegments(repeat("á", 134))).toBe(2);
    expect(smsSegments(repeat("á", 135))).toBe(3);
  });

  it("counts a character outside the Basic Multilingual Plane as two code units", () => {
    expect(smsSegments(repeat("👍", 35))).toBe(1);
    expect(smsSegments(repeat("👍", 36))).toBe(2);
  });

  it("never splits a surrogate pair across two segments", () => {
    // 134 code units, which would fit two segments of 67 if the pair could
    // be split. The emoji moves whole to the second segment.
    expect(smsSegments(`${repeat("á", 66)}👍${repeat("á", 66)}`)).toBe(3);
    expect(smsSegments(`${repeat("á", 65)}👍${repeat("á", 67)}`)).toBe(2);
  });
});

describe("the receipt's segment figures", () => {
  it("counts nothing for an empty text or a call", () => {
    expect(smsSegments("")).toBe(0);
    expect(messageSegments("", "sms")).toBe(0);
    expect(messageSegments(repeat("a", 200), "voice")).toBe(0);
    expect(messageSegments(`${repeat("a", 152)}[${repeat("a", 152)}`, "sms")).toBe(3);
  });
});

describe("the receipts blueprint's copy", () => {
  it("counts the same segments as the app for each rule's cases and a run of mixed texts", () => {
    const pieces = ["a", "é", "ç", "{", "€", "\f", "👍", "\n", " ", "`", "Ω", "á"];
    const gsmPieces = pieces.filter((piece) => smsEncodingOf(piece) === "gsm7");
    const texts = ["", repeat("a", 160), repeat("a", 161), `${repeat("a", 152)}[${repeat("a", 152)}`, `${repeat("á", 66)}👍${repeat("á", 66)}`, repeat("👍", 36)];
    // A fixed sequence, so a failure always shows the same text.
    let seed = 7;
    const next = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed;
    };
    for (let index = 0; index < 400; index += 1) {
      const choices = index % 2 === 0 ? gsmPieces : pieces;
      const length = next() % 340;
      texts.push(Array.from({ length }, () => choices[next() % choices.length]).join(""));
    }
    for (const text of texts) expect(estimateSegments(text), JSON.stringify(text)).toBe(smsSegments(text));
  });
});
