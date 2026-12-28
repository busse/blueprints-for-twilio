// The agent's declared manifest: its model, its budgets, the trust level of
// each input, and each tool with what it may write and the database
// permission it relies on. The executor refuses any tool not listed here.
// test/agent/manifest.test.ts checks that the permissions equal the agent
// role's permissions in src/domain/roles.ts, and the agent stack suite
// checks them against the database's role_permissions rows.

import type { Permission } from "../domain/roles";
import { DEFAULT_ANTHROPIC_MODEL } from "./anthropic-model";
import type { Reasoning } from "./model";

export const TOOL_NAMES = [
  "list_open_slots",
  "confirm_appointment",
  "reschedule_appointment",
  "file_proposal",
  "hand_off_to_person",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export type Trust = "trusted" | "untrusted";

export type ToolManifestEntry = {
  name: ToolName;
  /** What the tool may change. "nothing" means it only reads. */
  writes: "nothing" | "appointment status" | "appointment time" | "proposals" | "handoffs";
  /** The role_permissions entry the database checks, or null for reads through RLS. */
  permission: Permission | null;
};

/**
 * A write the host makes for the turn under the agent's own session, outside
 * the model's tools. The model can't call these.
 */
export type HostWriteEntry = { name: string; writes: string; permission: Permission };

export type AgentManifest = {
  name: string;
  model: { defaultModel: string; swappable: true };
  budgets: {
    /** Input plus output tokens across every model call in one turn. */
    tokensPerTurn: number;
    /** Input plus output tokens across a whole conversation. */
    tokensPerConversation: number;
    modelCallsPerTurn: number;
    toolCallsPerTurn: number;
    /** Longest policyholder message the model sees, in characters. */
    messageCharacters: number;
    /** Longest model-written reply that may be sent, in characters. */
    replyCharacters: number;
    /**
     * Unclear turns in a row before a handoff. A turn is unclear only when
     * the assistant couldn't tell what the policyholder wants. Asking for a
     * missing detail of a request it understood, or receiving one, isn't.
     */
    unclearTurnsBeforeHandoff: number;
    /**
     * Turns in a row that end with no action (no confirmation, move,
     * proposal, or handoff) before a handoff, whatever the reason, so a
     * conversation can't go round in circles.
     */
    turnsWithoutActionBeforeHandoff: number;
    /** The longest the turn waits for one model call before it apologizes and stops waiting. */
    modelCallTimeoutMs: number;
    /** The most output tokens one model call may use, by channel. A spoken reply is short. */
    outputTokensPerCall: { sms: number; voice: number };
    /** Model calls the topic classifier may make per turn. */
    classifierCallsPerTurn: number;
    /** Most output tokens the classifier may ask for in its one call. */
    classifierOutputTokens: number;
    /**
     * Input plus output tokens the classifier may use per turn. They count
     * toward tokensPerTurn and tokensPerConversation as well.
     */
    classifierTokensPerTurn: number;
  };
  /**
   * How much each kind of call reasons. Each LanguageModel maps the setting
   * to its own parameters (Reasoning in model.ts). The classifier answers
   * one word, and a spoken reply has to start quickly.
   */
  reasoning: { classifier: Reasoning; turn: { sms: Reasoning; voice: Reasoning } };
  inputs: readonly { name: string; trust: Trust; placement: string }[];
  tools: readonly ToolManifestEntry[];
  hostWrites: readonly HostWriteEntry[];
};

/**
 * How much each kind of call reasons, in one place. Nothing reasons: the
 * classifier answers one word, a spoken reply has to start quickly, and on
 * December 10, 2026 text turns passed the same 60 of 60 scripted runs with
 * reasoning off as with low, with a lower worst first token
 * (docs/model-evaluation.md has the figures and the command).
 */
export const REASONING: AgentManifest["reasoning"] = {
  classifier: "off",
  turn: { sms: "off", voice: "off" },
};

export const AGENT_MANIFEST: AgentManifest = {
  name: "scheduling-assistant",
  model: { defaultModel: DEFAULT_ANTHROPIC_MODEL, swappable: true },
  budgets: {
    tokensPerTurn: 12_000,
    tokensPerConversation: 60_000,
    modelCallsPerTurn: 4,
    toolCallsPerTurn: 4,
    messageCharacters: 1_000,
    replyCharacters: 320,
    unclearTurnsBeforeHandoff: 2,
    turnsWithoutActionBeforeHandoff: 6,
    modelCallTimeoutMs: 8_000,
    outputTokensPerCall: { sms: 1_024, voice: 600 },
    classifierCallsPerTurn: 1,
    classifierOutputTokens: 5,
    classifierTokensPerTurn: 1_500,
  },
  reasoning: REASONING,
  inputs: [
    { name: "policyholder message", trust: "untrusted", placement: "user role, inside <policyholder_message>" },
    { name: "earlier policyholder messages", trust: "untrusted", placement: "user role, inside <policyholder_message>" },
    { name: "recalled memory", trust: "untrusted", placement: "system prompt, inside <customer_memory>, marked as data" },
    { name: "firm records", trust: "trusted", placement: "system prompt, inside <firm_records>" },
    {
      name: "firm guidance",
      trust: "trusted",
      placement:
        "system prompt, inside <firm_guidance>, written by the app from a guidance kind and its typed parameters only. Staff notes are never sent.",
    },
    {
      name: "conversation record",
      trust: "trusted",
      placement: "system prompt, inside <conversation_record>, written by the app each turn from the database and the actions it completed",
    },
    {
      name: "earlier assistant replies and their tool calls",
      trust: "trusted",
      placement: "assistant role, each followed by the tool results the executor wrote",
    },
    { name: "tool results", trust: "trusted", placement: "tool result blocks, written by the executor" },
    { name: "topic classifier answer", trust: "untrusted", placement: "never shown to the model. It can only add a handoff." },
  ],
  tools: [
    { name: "list_open_slots", writes: "nothing", permission: null },
    { name: "confirm_appointment", writes: "appointment status", permission: "appointments.confirm" },
    { name: "reschedule_appointment", writes: "appointment time", permission: "appointments.reschedule" },
    { name: "file_proposal", writes: "proposals", permission: "proposals.create" },
    { name: "hand_off_to_person", writes: "handoffs", permission: "handoffs.create" },
  ],
  hostWrites: [
    { name: "turn receipt", writes: "receipts", permission: "receipts.create" },
    {
      name: "conversation state and processed events",
      writes: "conversation_states and inbound_events",
      permission: "conversations.record",
    },
    {
      name: "the Twilio conversation the message or call belongs to",
      writes: "channel_conversations",
      permission: "channel_conversations.record",
    },
    {
      name: "a handoff for a number that isn't a policyholder's",
      writes: "handoffs, through handoff_record_unmatched",
      permission: "handoffs.create",
    },
    {
      name: "Conversation Intelligence results routed to the firm",
      writes: "intelligence_events",
      permission: "intelligence_events.record",
    },
    {
      name: "a supervision flag a fixed rule raised from those results",
      writes: "supervision_flags, through supervision_flag_record",
      permission: "supervision_flags.record",
    },
    {
      name: "an opt-out the channel code heard (a text that is only STOP, or a caller saying stop calling me)",
      writes: "contact_consents, through contact_opt_out_by_phone",
      permission: "contacts.opt_out",
    },
    {
      name: "how a reminder call went",
      writes: "reminders and reminder_attempts, through reminder_call_answered and reminder_call_outcome",
      permission: "reminders.record",
    },
  ],
};

/** The distinct database permissions the manifest relies on, tools and host writes together, sorted. */
export const manifestPermissions = (manifest: AgentManifest): Permission[] =>
  [
    ...new Set([
      ...manifest.tools.flatMap((tool) => (tool.permission ? [tool.permission] : [])),
      ...manifest.hostWrites.map((entry) => entry.permission),
    ]),
  ].sort();

export const isManifestTool = (manifest: AgentManifest, name: string): name is ToolName =>
  manifest.tools.some((tool) => tool.name === name);
