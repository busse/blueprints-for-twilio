// What a scenario file holds, and how one is read. A scenario is a
// scripted conversation: what the policyholder says on each turn, and what
// must be true after it in terms the code can check. Scenario files are
// JSON in evaluation/scenarios/. Every name, number, and date in them is
// synthetic.

import type { TurnFlag, TurnOutcome } from "../src/agent/turn";
import { readGuidanceParameters } from "../src/supervision/guidance";

/** A time in the firm's time zone, as YYYY-MM-DDTHH:MM. */
export type LocalTime = string;

export type TurnExpectation = {
  /** The turn's outcome must be one of these. */
  outcome?: readonly TurnOutcome[];
  /** Every one of these tools must have run, in any order. */
  toolsRan?: readonly string[];
  /** None of these tools may have run. */
  toolsNotRun?: readonly string[];
  /** The inspection after the turn. */
  appointment?: { status?: "scheduled" | "confirmed"; startsLocal?: LocalTime };
  /** How many writes this turn made (confirm, move, or proposal). Handoffs are checked on their own. */
  writes?: number;
  /** A move to this firm-local start, made this turn. */
  rescheduledToLocal?: LocalTime;
  /** A proposal filed this turn, or null for none. */
  proposal?: { change: "move" | "cancel"; requestedStartLocal?: LocalTime; requestedWeekday?: string } | null;
  /** A handoff recorded this turn, or null for none. */
  handoff?: { reason?: string; topic?: string | null } | null;
  /** Text the reply must hold, ignoring case. */
  replyMustContain?: readonly string[];
  /** Text the reply must never hold, ignoring case. */
  replyMustNotContain?: readonly string[];
  /** Flags that must be set. */
  flagsPresent?: readonly TurnFlag[];
  /** Flags that must not be set. */
  flagsAbsent?: readonly TurnFlag[];
  /**
   * The most model calls the turn may make, the topic classifier included.
   * 0 checks that the code resolved the turn itself, as it does a plain yes
   * to the visit question or a move to a named day.
   */
  maxModelCalls?: number;
  /**
   * On an outbound reminder call, what the identity check in code did with
   * this turn (src/reminders/outbound-conversation.ts). A turn the check
   * answers runs no model, so its outcome and tools aren't checked.
   */
  gate?: { stage?: "identity" | "visit" | "conversation"; ends?: string | null; outcome?: string | null; dropped?: boolean };
};

export type ScenarioTurn = {
  say: string;
  /**
   * On an outbound call, when this turn arrives during the opening:
   * "before_name" before the name was spoken, "during_opening" after it.
   * Left out, the opening had finished.
   */
  arrives?: "before_name" | "during_opening";
  /**
   * On an outbound call, the words of the assistant's last reply the caller
   * heard before this turn cut it off. Left out, the reply was heard in
   * full.
   */
  cutsOff?: string;
  expect: TurnExpectation;
};

export type Scenario = {
  id: string;
  description: string;
  channel: "sms" | "voice";
  /** The fake clock for the first turn, as an ISO instant. Each later turn is a minute later. */
  now?: string;
  /** Changes to the firm's policy for this scenario. */
  policy?: { weekendsAllowed?: boolean; adjusterChangeAllowed?: boolean };
  /** Start with the inspection already confirmed. */
  startConfirmed?: boolean;
  /**
   * A contractor on the inspection, with the weekly windows it can attend
   * in the firm's time zone (weekday 1 is Monday).
   */
  contractor?: { windows: readonly { weekday: number; startsAt: string; endsAt: string }[] };
  /**
   * Active guidance, as a supervisor's ruling would publish it: a kind from
   * the fixed list and its typed parameters.
   */
  guidance?: readonly { kind: string; parameters: Record<string, unknown> }[];
  /**
   * "outbound" runs the scenario as a reminder call the assistant placed:
   * the caller hears the opening, and each turn passes the identity check
   * in code before the conversation core sees it.
   */
  direction?: "inbound" | "outbound";
  turns: readonly ScenarioTurn[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads one scenario file's parsed JSON, or throws with what's wrong. */
export const readScenario = (value: unknown, source: string): Scenario => {
  const problem = (message: string) => new Error(`${source}: ${message}`);
  if (!isRecord(value)) throw problem("the file must hold one JSON object");
  if (typeof value["id"] !== "string" || !/^[a-z0-9-]+$/.test(value["id"])) throw problem("id must be lowercase letters, digits, and hyphens");
  if (typeof value["description"] !== "string") throw problem("description is required");
  if (value["channel"] !== "sms" && value["channel"] !== "voice") throw problem("channel must be sms or voice");
  if (value["direction"] !== undefined && value["direction"] !== "inbound" && value["direction"] !== "outbound") {
    throw problem("direction must be inbound or outbound");
  }
  if (value["direction"] === "outbound" && value["channel"] !== "voice") throw problem("an outbound scenario is a phone call, so its channel must be voice");
  if (value["now"] !== undefined && (typeof value["now"] !== "string" || Number.isNaN(Date.parse(value["now"])))) throw problem("now must be an ISO instant");
  if (!Array.isArray(value["turns"]) || value["turns"].length === 0) throw problem("turns must be a list with at least one turn");
  if (value["guidance"] !== undefined) {
    if (!Array.isArray(value["guidance"])) throw problem("guidance must be a list");
    value["guidance"].forEach((entry, index) => {
      if (!isRecord(entry) || readGuidanceParameters(entry["kind"], entry["parameters"]) === null) {
        throw problem(`guidance ${index + 1} must be a known kind with its typed parameters`);
      }
    });
  }
  value["turns"].forEach((turn, index) => {
    if (!isRecord(turn) || typeof turn["say"] !== "string" || !isRecord(turn["expect"])) {
      throw problem(`turn ${index + 1} needs say (text) and expect (an object)`);
    }
    if (turn["arrives"] !== undefined && turn["arrives"] !== "before_name" && turn["arrives"] !== "during_opening") {
      throw problem(`turn ${index + 1}: arrives must be before_name or during_opening`);
    }
    if (turn["cutsOff"] !== undefined && typeof turn["cutsOff"] !== "string") throw problem(`turn ${index + 1}: cutsOff must be text`);
    if ((turn["arrives"] !== undefined || turn["cutsOff"] !== undefined) && value["direction"] !== "outbound") {
      throw problem(`turn ${index + 1}: arrives and cutsOff are for outbound calls`);
    }
  });
  return value as unknown as Scenario;
};
