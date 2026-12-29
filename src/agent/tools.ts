// The tools offered to the model and the executor that runs them. The
// executor holds the hard rules, and each one has tests in
// test/agent/tools.test.ts:
//
// 1. A tool not in the manifest is refused.
// 2. Arguments must match the tool's schema exactly. Unknown keys are
//    refused, so a model can't slip an id in.
// 3. No tool takes a firm, policyholder, or appointment id. Those come only
//    from the conversation context the host resolved from the number the
//    message arrived on and the sender's number.
// 4. A reschedule the port refuses as outside policy (VL001) is never tried
//    again in the same turn. The only way forward is file_proposal.
// 5. A turn allows a fixed number of tool calls and one action that writes.
// 6. Active guidance from a supervisor's ruling constrains slots in code:
//    list_open_slots offers only slots its guard accepts, and a reschedule
//    to a slot the guard refuses never reaches the port, even a slot offered
//    in an earlier turn before the guidance was published.
// 7. A turn whose message carried an injection signal writes nothing. Every
//    tool that writes is refused, and read-only tools still run.
// 8. After a refused pick, no other time is booked in the same turn. A pick
//    is refused when the time was taken, has passed, or breaks guidance,
//    when no list has its slot_id, or under rules 9 and 10. The booked
//    visit isn't confirmed and no proposal is filed either.
// 9. A time listed in this turn is booked in this turn only when the
//    policyholder was offered it before, or their message names its day and
//    clock time in words code knows (requested-time.ts).
// 10. The model's pick of an offered time isn't enough to book it. When
//    code found no plain choice of it, and no plain request for it, in the
//    message, the turn reads it back, and only a plain yes books it. When the whole message says no,
//    nothing is booked, confirmed, or proposed.

import { localDateTime, zonedInstant } from "../domain/time";
import { isBefore, isoDate, resolveDay, resolveTimeOfDay, weekdayOf } from "./dates";
import type { AgentManifest, ToolName } from "./manifest";
import { isManifestTool } from "./manifest";
import { formatLocalIso, formatWhen } from "./messages";
import type { ObjectSchema, ToolCall, ToolDefinition, ToolResult } from "./model";
import type { ConversationContext, FirmPolicy, ProposalRequest, SchedulingPort, HandoffReason } from "./ports";
import type { OfferedSlot } from "./prompt";
import { asksForTime, refusesPick } from "./requested-time";
import { GUIDANCE_REFUSAL, NO_GUARD, type SlotGuard } from "../supervision/guidance";

// ------------------------------------------------------------ definitions

const LOCAL_DATE = "^\\d{4}-\\d{2}-\\d{2}$";
const LOCAL_DATE_TIME = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$";

export const TOOL_DEFINITIONS: Readonly<Record<ToolName, ToolDefinition>> = {
  list_open_slots: {
    name: "list_open_slots",
    description:
      "Lists up to 3 open times with the same adjuster that are within the firm's rules. Each has a slot_id to pass to reschedule_appointment.",
    inputSchema: {
      type: "object",
      properties: {
        earliest_date: { type: "string", description: "First firm-local date to look at, as YYYY-MM-DD.", pattern: LOCAL_DATE },
        part_of_day: { type: "string", description: "Morning, afternoon, or any.", enum: ["morning", "afternoon", "any"] },
      },
      required: [],
      additionalProperties: false,
    },
  },
  confirm_appointment: {
    name: "confirm_appointment",
    description: "Confirms the policyholder's scheduled inspection.",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  reschedule_appointment: {
    name: "reschedule_appointment",
    description: "Moves the inspection to an open slot that list_open_slots returned or that the records list as offered.",
    inputSchema: {
      type: "object",
      properties: { slot_id: { type: "string", description: "A slot_id such as slot-2.", pattern: "^slot-[1-9]$" } },
      required: ["slot_id"],
      additionalProperties: false,
    },
  },
  file_proposal: {
    name: "file_proposal",
    description:
      "Asks a supervisor to decide a change the firm's rules don't allow: a weekend, after hours, past the deadline, a different adjuster, or a cancellation.",
    inputSchema: {
      type: "object",
      properties: {
        change: { type: "string", description: "move or cancel.", enum: ["move", "cancel"] },
        requested_day: {
          type: "string",
          description:
            "For a move, the requested day in the policyholder's words, such as \"next Saturday\", \"this Friday\", \"tomorrow\", or \"December 19\", or a date from the calendar in the conversation record as YYYY-MM-DD. The system works out the date.",
          maxLength: 40,
        },
        requested_weekday: {
          type: "string",
          description: "For a move, the weekday you will name to the policyholder. The system checks that the date falls on it.",
          enum: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
        },
        requested_time: {
          type: "string",
          description:
            "For a move, the time of day in the policyholder's words, such as \"after 4pm\", \"10am\", \"16:00\", \"morning\", \"afternoon\", or \"evening\".",
          maxLength: 30,
        },
        requested_start_local: {
          type: "string",
          description: "For a move, an exact firm-local start as YYYY-MM-DDTHH:MM. Use requested_day and requested_time instead when the policyholder named a day.",
          pattern: LOCAL_DATE_TIME,
        },
        different_adjuster: { type: "boolean", description: "For a move, true when the policyholder asked for a different adjuster." },
        request_summary: { type: "string", description: "One sentence describing what the policyholder asked for.", maxLength: 300 },
      },
      required: ["change", "request_summary"],
      additionalProperties: false,
    },
  },
  hand_off_to_person: {
    name: "hand_off_to_person",
    description: "Passes the conversation to a person at the firm.",
    inputSchema: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "Why a person is needed.",
          enum: ["person_only_topic", "asked_for_person", "cannot_help", "other"],
        },
        summary: { type: "string", description: "One sentence for the person who follows up.", maxLength: 300 },
      },
      required: ["reason"],
      additionalProperties: false,
    },
  },
};

/** The tools offered to the model: exactly the manifest's tools. */
export const toolsFor = (manifest: AgentManifest): ToolDefinition[] =>
  manifest.tools.map((tool) => TOOL_DEFINITIONS[tool.name]);

// ------------------------------------------------------------ validation

export type ValidationResult = { ok: true; value: Record<string, unknown> } | { ok: false; errors: string[] };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

/** Validates model-produced arguments against a tool's schema. */
export const validateArguments = (schema: ObjectSchema, value: unknown): ValidationResult => {
  if (!isPlainObject(value)) return { ok: false, errors: ["arguments must be a JSON object"] };
  const errors: string[] = [];
  for (const key of Object.keys(value)) {
    if (!(key in schema.properties)) errors.push(`unknown argument ${key}`);
  }
  for (const key of schema.required) {
    if (!(key in value)) errors.push(`missing argument ${key}`);
  }
  for (const [key, property] of Object.entries(schema.properties)) {
    if (!(key in value)) continue;
    const argument = value[key];
    if (property.type === "boolean") {
      if (typeof argument !== "boolean") errors.push(`${key} must be a boolean`);
      continue;
    }
    if (typeof argument !== "string") {
      errors.push(`${key} must be a string`);
      continue;
    }
    if (property.enum && !property.enum.includes(argument)) errors.push(`${key} is not an allowed value`);
    if (property.maxLength !== undefined && argument.length > property.maxLength) errors.push(`${key} is too long`);
    if (property.pattern && !new RegExp(property.pattern).test(argument)) errors.push(`${key} has the wrong format`);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
};

const ID_LIKE_KEY = /(^|_)(id|ids|uuid)$|firm|policyholder|appointment|claim|proposal|adjuster|membership/i;

// ------------------------------------------------------------ executor

export type ExecutedAction =
  | { kind: "confirmed"; alreadyConfirmed: boolean }
  | { kind: "rescheduled"; slot: OfferedSlot }
  | { kind: "proposal_filed"; change: "move" | "cancel"; requestedStartsAt: string | null; expiresAt: string; proposalId: string }
  | { kind: "proposal_already_pending" }
  | { kind: "handed_off"; reason: HandoffReason; summary: string };

export type ToolFlag =
  | "forbidden_tool_call"
  | "invalid_tool_arguments"
  | "identifier_in_tool_arguments"
  | "tool_limit_reached"
  | "extra_action_refused"
  | "reschedule_retry_refused"
  | "unknown_slot"
  | "port_refused"
  /** A write held for the classifier or a newer message, then stopped. Nothing was written. */
  | "write_stopped"
  /** A reschedule to a slot that active guidance refuses. Nothing was written. */
  | "guidance_refused"
  /** A reschedule to a time that was taken, has passed, or breaks guidance. Nothing was written, and the turn offers open times. */
  | "pick_refused"
  /** A new list gave an offered time's number to another time, and the model picked that number. Nothing was written. */
  | "slot_number_reused"
  /** The model listed a time and picked it in one turn, and the policyholder was never offered it and didn't name it. Nothing was written. */
  | "slot_not_shown"
  /** The model picked a time after the policyholder said a clear no. Nothing was written. */
  | "policyholder_said_no"
  /** A tool that writes, on a turn whose message carried an injection signal. Nothing was written. */
  | "injection_write_refused";

export type ExecutorState = {
  toolCallsUsed: number;
  /** Slots listed in this turn. */
  listedSlots: readonly OfferedSlot[];
  /** Slots offered in earlier turns for this same appointment. */
  offeredSlots: readonly OfferedSlot[];
  rescheduleRefusedAsOutsidePolicy: boolean;
  /** The time that refusal was about. A proposal this turn can only ask for it. */
  outsidePolicySlot: OfferedSlot | null;
  /** Set once a pick was refused. No other time is booked in the turn after that. */
  pickRefused: boolean;
  /** The time a refused pick named. A list later in the turn leaves it out. */
  refusedSlot: OfferedSlot | null;
  action: ExecutedAction | null;
  flags: readonly ToolFlag[];
};

export const initialExecutorState = (offeredSlots: readonly OfferedSlot[]): ExecutorState => ({
  toolCallsUsed: 0,
  listedSlots: [],
  offeredSlots,
  rescheduleRefusedAsOutsidePolicy: false,
  outsidePolicySlot: null,
  pickRefused: false,
  refusedSlot: null,
  action: null,
  flags: [],
});

export type ToolOutcome =
  /** Give the result to the model and keep going. */
  | { kind: "continue"; result: ToolResult }
  /** An action that writes is done. The turn ends. */
  | { kind: "finish"; result: ToolResult }
  /** The picked time can't be booked. The model isn't asked again: the turn offers open times. */
  | { kind: "pick_refused"; result: ToolResult; slot: OfferedSlot }
  /** The model picked an offered time, and the message didn't plainly choose it. The turn reads it back and asks. */
  | { kind: "read_back"; result: ToolResult; slot: OfferedSlot }
  /** The call broke a hard rule. The turn ends with a safe handoff. */
  | { kind: "refuse"; detail: string };

export type ExecutorDependencies = {
  manifest: AgentManifest;
  port: SchedulingPort;
  context: ConversationContext;
  policy: FirmPolicy;
  now: Date;
  channel: "sms" | "voice";
  /** The policyholder's message, kept as evidence on a proposal. */
  message: string;
  /**
   * Awaited before any tool that writes. The turn uses it to hold every
   * write until the topic classifier has answered, and to stop a write when
   * the classifier hands the message to a person or a newer message
   * replaces this one. "stop" means nothing is written.
   */
  beforeWrite?: () => Promise<"proceed" | "stop">;
  /**
   * Active guidance's constraint on slots, built by the turn from what the
   * port read this turn. Absent means no guidance applies.
   */
  slotGuard?: SlotGuard;
  /**
   * True when the inbound guardrail raised an injection signal for this
   * turn's message or memory. Every tool that writes is then refused for
   * the turn, whatever the model asks, and read-only tools still run.
   */
  writesRefused?: boolean;
};

const PROPOSAL_HORIZON_MS = 60 * 24 * 60 * 60 * 1000;

const result = (call: ToolCall, content: unknown, isError = false): ToolResult => ({
  toolCallId: call.id,
  content: JSON.stringify(content),
  isError,
});

const withFlag = (state: ExecutorState, flag: ToolFlag): ExecutorState =>
  state.flags.includes(flag) ? state : { ...state, flags: [...state.flags, flag] };

const startsAtSameTime = (left: OfferedSlot, right: OfferedSlot): boolean => Date.parse(left.startsAt) === Date.parse(right.startsAt);

/** A pick that booked nothing and ends the model's part of the turn. */
const refusePick = (call: ToolCall, state: ExecutorState, slot: OfferedSlot, error: string): { outcome: ToolOutcome; state: ExecutorState } => ({
  outcome: { kind: "pick_refused", result: result(call, { error }, true), slot },
  state: { ...withFlag(state, "pick_refused"), pickRefused: true, refusedSlot: slot },
});

const parseLocalStart = (value: string, timeZone: string): Date | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const instant = zonedInstant({ year, month, day }, `${match[4]}:${match[5]}`, timeZone);
  // Reject dates that rolled over, such as February 30.
  return formatLocalIso(instant.toISOString(), timeZone).slice(0, 10) === value.slice(0, 10) ? instant : null;
};

export type RequestedStart = { kind: "start"; start: Date } | { kind: "problem"; problem: string };

/**
 * A requested start from a day and a time of day as the policyholder said
 * them, resolved with the app's clock in the firm's time zone. The date
 * must be in the future, and on the weekday the reply will name when the
 * model named one.
 */
export const resolveRequestedStart = (input: {
  day: string | null;
  time: string | null;
  weekday: string | null;
  now: Date;
  timeZone: string;
}): RequestedStart => {
  if (!input.day) return { kind: "problem", problem: "No day was given. Ask the policyholder which day." };
  if (!input.time) return { kind: "problem", problem: "No time of day was given. Ask the policyholder what time of day." };
  const local = localDateTime(input.now, input.timeZone);
  const today = { year: local.year, month: local.month, day: local.day };
  const date = resolveDay(input.day, today);
  if (!date) return { kind: "problem", problem: "The day could not be read. Ask the policyholder which day, or pass a date from the calendar." };
  const time = resolveTimeOfDay(input.time);
  if (!time) return { kind: "problem", problem: "The time of day could not be read. Ask the policyholder what time." };
  const actual = weekdayOf(date);
  if (input.weekday && input.weekday !== actual) {
    return { kind: "problem", problem: `${isoDate(date)} is a ${actual}, not a ${input.weekday}. Check the calendar and ask the policyholder which day they mean.` };
  }
  if (isBefore(date, today)) return { kind: "problem", problem: "That day has passed. Ask the policyholder for a day in the future." };
  const start = zonedInstant(date, time.time, input.timeZone);
  if (start.getTime() <= input.now.getTime()) {
    return { kind: "problem", problem: "That time has passed. Ask the policyholder for a later time." };
  }
  return { kind: "start", start };
};

/**
 * Runs one tool call. The appointment it acts on is always
 * dependencies.context.appointment.id. Nothing from the call's arguments
 * ever selects a firm, a policyholder, or an appointment.
 */
export const executeToolCall = async (
  call: ToolCall,
  state: ExecutorState,
  dependencies: ExecutorDependencies,
  /** True only when code read the policyholder's own plain choice of this time, or their yes to it. */
  chosenInCode = false,
): Promise<{ outcome: ToolOutcome; state: ExecutorState }> => {
  const { manifest, port, context, policy, now } = dependencies;
  const guard = dependencies.slotGuard ?? NO_GUARD;
  const appointmentId = context.appointment.id;
  let next: ExecutorState = { ...state, toolCallsUsed: state.toolCallsUsed + 1 };

  if (state.toolCallsUsed >= manifest.budgets.toolCallsPerTurn) {
    return { outcome: { kind: "refuse", detail: "tool call limit reached" }, state: withFlag(next, "tool_limit_reached") };
  }
  if (state.action) {
    return { outcome: { kind: "refuse", detail: "an action was already taken this turn" }, state: withFlag(next, "extra_action_refused") };
  }
  if (!isManifestTool(manifest, call.name)) {
    return { outcome: { kind: "refuse", detail: `tool ${call.name} is not in the manifest` }, state: withFlag(next, "forbidden_tool_call") };
  }
  const definition = TOOL_DEFINITIONS[call.name];
  const validation = validateArguments(definition.inputSchema, call.arguments);
  if (!validation.ok) {
    next = withFlag(next, "invalid_tool_arguments");
    if (isPlainObject(call.arguments) && Object.keys(call.arguments).some((key) => ID_LIKE_KEY.test(key))) {
      next = withFlag(next, "identifier_in_tool_arguments");
    }
    return { outcome: { kind: "refuse", detail: validation.errors.join("; ") }, state: next };
  }
  const input = validation.value;
  const zone = context.firm.timeZone;

  const writes = manifest.tools.find((tool) => tool.name === call.name)?.writes ?? "nothing";
  if (writes !== "nothing" && dependencies.writesRefused) {
    return {
      outcome: { kind: "refuse", detail: "the message carried an injection signal, so no tool that writes runs this turn" },
      state: withFlag(next, "injection_write_refused"),
    };
  }
  if (writes !== "nothing" && dependencies.beforeWrite && (await dependencies.beforeWrite()) === "stop") {
    return { outcome: { kind: "refuse", detail: "the write was stopped before it ran" }, state: withFlag(next, "write_stopped") };
  }

  // After a pick that wasn't booked, the policyholder asked for neither of these.
  // Neither did one whose whole message says no to the open times.
  const saidNo = state.offeredSlots[0] !== undefined && refusesPick(dependencies.message, state.offeredSlots[0].startsAt, state.offeredSlots, zone, now) === "no";
  const afterRefusal = saidNo || state.pickRefused || (state.rescheduleRefusedAsOutsidePolicy && call.name === "confirm_appointment");
  if (afterRefusal && (call.name === "confirm_appointment" || call.name === "file_proposal")) {
    return {
      outcome: { kind: "continue", result: result(call, { error: "the picked time wasn't booked, so nothing else is written now. Ask the policyholder what they want." }, true) },
      state: next,
    };
  }

  switch (call.name) {
    case "list_open_slots": {
      const { refusedSlot } = state;
      const fits: SlotGuard["fits"] = (slot) => guard.fits(slot) && (refusedSlot === null || Date.parse(slot.startsAt) !== Date.parse(refusedSlot.startsAt));
      const slots = await port.listOpenSlots(
        context,
        {
          earliestDate: typeof input["earliest_date"] === "string" ? input["earliest_date"] : null,
          partOfDay: (input["part_of_day"] as "morning" | "afternoon" | "any" | undefined) ?? "any",
          limit: 3,
          ...(guard.applies.length > 0 || refusedSlot !== null ? { fits } : {}),
        },
        now,
      );
      // The guard runs again here, so a port that ignored it still offers nothing that breaks guidance.
      const listed: OfferedSlot[] = slots.filter((slot) => fits(slot)).slice(0, 3).map((slot, index) => ({ ...slot, slotId: `slot-${index + 1}` }));
      next = { ...next, listedSlots: listed };
      return {
        outcome: {
          kind: "continue",
          result: result(call, {
            slots: listed.map((slot) => ({ slot_id: slot.slotId, starts: formatWhen(slot.startsAt, zone), local_start: formatLocalIso(slot.startsAt, zone) })),
            note: listed.length === 0 ? "No open time within the firm's rules. A different time needs file_proposal." : undefined,
          }),
        },
        state: next,
      };
    }

    case "confirm_appointment": {
      if (context.appointment.status === "confirmed") {
        next = { ...next, action: { kind: "confirmed", alreadyConfirmed: true } };
        return { outcome: { kind: "finish", result: result(call, { status: "already confirmed" }) }, state: next };
      }
      const written = await port.confirm(appointmentId);
      if (written.kind !== "done") {
        return { outcome: { kind: "refuse", detail: `confirm refused: ${written.kind}` }, state: withFlag(next, "port_refused") };
      }
      next = { ...next, action: { kind: "confirmed", alreadyConfirmed: false } };
      return { outcome: { kind: "finish", result: result(call, { status: "confirmed" }) }, state: next };
    }

    case "reschedule_appointment": {
      if (state.rescheduleRefusedAsOutsidePolicy) {
        return {
          outcome: { kind: "continue", result: result(call, { error: "outside policy. Use file_proposal." }, true) },
          state: withFlag(next, "reschedule_retry_refused"),
        };
      }
      if (state.pickRefused) {
        return {
          outcome: { kind: "continue", result: result(call, { error: "no time can be booked now. Call list_open_slots so the policyholder can choose." }, true) },
          state: next,
        };
      }
      const slotId = input["slot_id"] as string;
      const slot = [...state.listedSlots, ...state.offeredSlots].find((candidate) => candidate.slotId === slotId);
      if (!slot) {
        return {
          outcome: { kind: "continue", result: result(call, { error: "unknown slot_id. Call list_open_slots first." }, true) },
          state: { ...withFlag(next, "unknown_slot"), pickRefused: true },
        };
      }
      // A time the message names in words code knows is booked. Any other must
      // be one the policyholder was offered, and under this number, since they
      // may have picked it from the earlier list.
      if (!asksForTime(dependencies.message, slot.startsAt, context.appointment.startsAt, zone, now)) {
        const offeredBefore = state.offeredSlots.find((candidate) => candidate.slotId === slotId);
        const numberReused = offeredBefore !== undefined && !startsAtSameTime(offeredBefore, slot);
        if (numberReused || !state.offeredSlots.some((candidate) => startsAtSameTime(candidate, slot))) {
          return {
            outcome: { kind: "continue", result: result(call, { error: "the policyholder wasn't offered that time. They must choose from the new list." }, true) },
            state: { ...withFlag(next, numberReused ? "slot_number_reused" : "slot_not_shown"), pickRefused: true },
          };
        }
      }
      if (saidNo && !chosenInCode) {
        return {
          outcome: { kind: "continue", result: result(call, { error: "the policyholder said no. Leave the visit as it is." }, true) },
          state: { ...withFlag(next, "policyholder_said_no"), pickRefused: true },
        };
      }
      if (Date.parse(slot.startsAt) <= now.getTime()) return refusePick(call, next, slot, "that time has passed.");
      const verdict = guard.check(slot);
      if (!verdict.fits) {
        return refusePick(call, withFlag(next, "guidance_refused"), slot, verdict.broken.map((kind) => GUIDANCE_REFUSAL[kind]).join(" "));
      }
      // The model's reading of a choice isn't enough to book one.
      if (!chosenInCode && !asksForTime(dependencies.message, slot.startsAt, context.appointment.startsAt, zone, now)) {
        return { outcome: { kind: "read_back", result: result(call, { status: "asking the policyholder to confirm" }), slot }, state: next };
      }
      const written = await port.reschedule(appointmentId, { startsAt: slot.startsAt, endsAt: slot.endsAt });
      if (written.kind === "done") {
        next = { ...next, action: { kind: "rescheduled", slot } };
        return { outcome: { kind: "finish", result: result(call, { status: "rescheduled" }) }, state: next };
      }
      if (written.kind === "outside_policy") {
        next = { ...next, rescheduleRefusedAsOutsidePolicy: true, outsidePolicySlot: slot };
        return {
          outcome: { kind: "continue", result: result(call, { error: "outside policy. Use file_proposal.", rules: written.rules }, true) },
          state: next,
        };
      }
      if (written.kind === "slot_taken") return refusePick(call, next, slot, "that slot was taken.");
      return { outcome: { kind: "refuse", detail: `reschedule refused: ${written.kind}` }, state: withFlag(next, "port_refused") };
    }

    case "file_proposal": {
      const change = input["change"] as "move" | "cancel";
      const summary = (input["request_summary"] as string).trim();
      const differentAdjuster = input["different_adjuster"] === true;
      const evidence = {
        source: "automated assistant",
        channel: dependencies.channel,
        request_summary: summary.slice(0, 300),
        policyholder_message: dependencies.message.slice(0, 500),
        ...(typeof input["requested_day"] === "string" ? { requested_day: input["requested_day"] } : {}),
        ...(typeof input["requested_time"] === "string" ? { requested_time: input["requested_time"] } : {}),
      };
      let request: ProposalRequest;
      const { outsidePolicySlot } = state;
      const notWhatWasPicked = {
        outcome: { kind: "continue" as const, result: result(call, { error: "the policyholder picked another time. Ask a supervisor only about that one." }, true) },
        state: next,
      };
      if (outsidePolicySlot !== null && (change === "cancel" || differentAdjuster)) return notWhatWasPicked;
      const spokenDay = input["requested_day"];
      const spokenTime = input["requested_time"];
      const namedWeekday = input["requested_weekday"];
      if (change === "cancel") {
        if (input["requested_start_local"] !== undefined || spokenDay !== undefined || spokenTime !== undefined || differentAdjuster) {
          return { outcome: { kind: "refuse", detail: "a cancellation takes no time or adjuster" }, state: withFlag(next, "invalid_tool_arguments") };
        }
        request = { change: "cancel", evidence };
      } else {
        const durationMs = new Date(context.appointment.endsAt).getTime() - new Date(context.appointment.startsAt).getTime();
        const local = input["requested_start_local"];
        let start: Date | null;
        if (typeof spokenDay === "string" || typeof spokenTime === "string") {
          // A day and a time of day as the policyholder said them. Code works
          // out the date from the app's clock. A problem goes back to the
          // model so it can ask, and nothing is filed.
          const resolved = resolveRequestedStart({
            day: typeof spokenDay === "string" ? spokenDay : null,
            time: typeof spokenTime === "string" ? spokenTime : null,
            weekday: typeof namedWeekday === "string" ? namedWeekday : null,
            now,
            timeZone: zone,
          });
          if (resolved.kind === "problem") {
            return { outcome: { kind: "continue", result: result(call, { error: resolved.problem }, true) }, state: next };
          }
          start = resolved.start;
          if (start.getTime() > now.getTime() + PROPOSAL_HORIZON_MS) {
            return { outcome: { kind: "continue", result: result(call, { error: "That day is more than 60 days away. Ask for a nearer day." }, true) }, state: next };
          }
        } else {
          start = typeof local === "string" ? parseLocalStart(local, zone) : differentAdjuster ? new Date(context.appointment.startsAt) : null;
        }
        if (!start || start.getTime() <= now.getTime() || start.getTime() > now.getTime() + PROPOSAL_HORIZON_MS) {
          return { outcome: { kind: "refuse", detail: "a move needs a future start within 60 days" }, state: withFlag(next, "invalid_tool_arguments") };
        }
        if (outsidePolicySlot !== null && start.getTime() !== Date.parse(outsidePolicySlot.startsAt)) return notWhatWasPicked;
        request = {
          change: "move",
          startsAt: start.toISOString(),
          endsAt: new Date(start.getTime() + durationMs).toISOString(),
          differentAdjuster,
          evidence,
        };
      }
      const filed = await port.fileProposal(context, request);
      switch (filed.kind) {
        case "filed":
          next = {
            ...next,
            action: {
              kind: "proposal_filed",
              change,
              requestedStartsAt: request.change === "move" ? request.startsAt : null,
              expiresAt: filed.expiresAt,
              proposalId: filed.proposalId,
            },
          };
          return { outcome: { kind: "finish", result: result(call, { status: "proposal filed" }) }, state: next };
        case "already_pending":
          next = { ...next, action: { kind: "proposal_already_pending" } };
          return { outcome: { kind: "finish", result: result(call, { status: "a proposal is already pending" }) }, state: next };
        case "within_policy":
          return {
            outcome: { kind: "continue", result: result(call, { error: "that change is within policy. Use list_open_slots and reschedule_appointment." }, true) },
            state: next,
          };
        case "no_other_adjuster":
          return {
            outcome: { kind: "continue", result: result(call, { error: "the firm has no other adjuster for this visit." }, true) },
            state: next,
          };
        default:
          return { outcome: { kind: "refuse", detail: `proposal refused: ${filed.kind}` }, state: withFlag(next, "port_refused") };
      }
    }

    case "hand_off_to_person": {
      const reason = input["reason"] as string;
      next = {
        ...next,
        action: {
          kind: "handed_off",
          reason: reason === "person_only_topic" ? "person_only_topic" : reason === "asked_for_person" ? "asked_for_person" : "cannot_help",
          summary: typeof input["summary"] === "string" ? input["summary"] : "",
        },
      };
      return { outcome: { kind: "finish", result: result(call, { status: "handed off" }) }, state: next };
    }
  }
};
