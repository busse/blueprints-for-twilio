// The local stand-in for a conversation, so the blueprint runs with no
// Twilio account and no model key. A rule-based assistant for a fictional
// piano tuner answers one customer about one appointment, and a fake model
// reports token usage the way the Anthropic Messages API does, prompt cache
// included. Every figure it reports is made up and fixed, so a conversation
// always meters the same. Only the meter and the receipt are the pattern.
// In the platform blueprint, the real model's usage and the real texts feed
// the same meter.

import { createMeter, type Meter, type ProviderUsage } from "../src/meter";
import type { Outcome } from "../src/outcomes";

export const BUSINESS_NAME = "Thistledown Piano Tuning";
export const MODEL_NAME = "claude-haiku-5-5";
export const CUSTOMER = { name: "Kimberly Tucker", phone: "+15555550161", appointmentId: "apt_tuning_0001" } as const;

/** The system prompt's fixed size in tokens. The first call writes it to the cache, and every later call reads it. */
const SYSTEM_PROMPT_TOKENS = 1_800;
/** What the fake model says each call took. */
const FAKE_MODEL_MS = 350;

export type Reply = { text: string; outcome: Outcome | null };

/** The rule-based assistant. An outcome ends the conversation. */
export const replyTo = (message: string, pendingMove: boolean): Reply => {
  const words = message.toLowerCase();
  if (/person|human|someone|call me/.test(words)) return { text: "I'll ask Kurt, our tuner, to call you back today. Thanks for your patience.", outcome: "handed_to_person" };
  if (/cancel/.test(words)) return { text: "Your tuning is cancelled. Text us when you'd like to book again.", outcome: "cancelled" };
  if (/move|friday|another|reschedule/.test(words)) return { text: "Friday at 2pm is open. Reply YES to move your tuning there.", outcome: null };
  if (/^\s*(yes|y|confirm|ok)\b/.test(words)) {
    return pendingMove ? { text: "Done. Your tuning is now Friday at 2pm.", outcome: "rescheduled" } : { text: "Thanks, your tuning on Thursday at 10am is confirmed.", outcome: "confirmed" };
  }
  if (/bye|thanks|no thanks/.test(words)) return { text: `Thanks for texting ${BUSINESS_NAME}. Goodbye.`, outcome: "no_action" };
  return { text: `Hi ${CUSTOMER.name.split(" ")[0]}, your piano tuning is Thursday at 10am. Reply YES to confirm, or ask to move it.`, outcome: null };
};

/** Usage for one call, as the provider reports it. */
const fakeProviderUsage = (callNumber: number, message: string, reply: string): ProviderUsage => ({
  input_tokens: 40 + Math.ceil(message.length / 4),
  output_tokens: Math.ceil(reply.length / 4),
  cache_creation_input_tokens: callNumber === 1 ? SYSTEM_PROMPT_TOKENS : 0,
  cache_read_input_tokens: callNumber === 1 ? 0 : SYSTEM_PROMPT_TOKENS,
});

/**
 * The assistant's side of one conversation. Each `answer` is one text in and
 * one reply out, with a function that counts that text on a meter. The first
 * text also recalls the customer's memory once.
 */
export const startAssistant = () => {
  let calls = 0;
  let pendingMove = false;
  let outcome: Outcome | null = null;
  return {
    answer: (message: string): { reply: Reply; count: (meter: Meter) => void } => {
      if (outcome !== null) throw new Error("the conversation has ended");
      calls += 1;
      const isFirst = calls === 1;
      const reply = replyTo(message, pendingMove);
      const usage = fakeProviderUsage(calls, message, reply.text);
      pendingMove = reply.text.startsWith("Friday at 2pm is open");
      outcome = reply.outcome;
      return {
        reply,
        count: (meter) => {
          if (isFirst) meter.memoryRecall();
          meter.inboundText(message);
          meter.modelCall(usage, FAKE_MODEL_MS);
          meter.outboundText(reply.text);
        },
      };
    },
  };
};

/** The same conversation on a meter in memory. `finish` returns what a receipt needs. */
export const startConversation = (startedAt: Date) => {
  const meter = createMeter({ modelName: MODEL_NAME, startedAt });
  const assistant = startAssistant();
  let outcome: Outcome | null = null;
  return {
    send: (message: string): Reply => {
      const { reply, count } = assistant.answer(message);
      count(meter);
      outcome = reply.outcome;
      return reply;
    },
    finish: (endedAt: Date) => ({ outcome: outcome ?? "no_action", metered: meter.finish(endedAt) }),
  };
};
