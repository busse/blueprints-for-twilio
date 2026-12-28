// Tenant routing. The firm an inbound message belongs to is decided only
// from server-side configuration: the Conversation Configuration id the
// event carries and the Twilio number it arrived on, looked up in a table
// built from the Worker's environment. Nothing the sender wrote is read
// here. The message text never reaches this module.
//
// The table comes from these keys, one pair per firm, the same names the
// Twilio setup scripts write to .env (scripts/twilio/firms.ts):
//
//   TWILIO_CONVERSATION_CONFIGURATION_ID_<FIRM>
//   TWILIO_PHONE_NUMBER_<FIRM>
//
// <FIRM> is the firm slug in capitals with hyphens as underscores, so
// TWILIO_PHONE_NUMBER_HARBOR_RIDGE belongs to the firm whose slug is
// harbor-ridge. The agent session checks that slug against the database.
//
// Rules, all of which fail closed:
// 1. Every identifier the event carries must map to a firm.
// 2. All of them must map to the same firm.
// 3. At least one must be present.
// 4. The firm must have a Conversation Configuration id, since that is
//    what its Agent Connect instance is built from.
// 5. A table with a value shared by two firms routes nothing.

import { E164_PATTERN, type InboundSmsEvent } from "./inbound-event";

export type FirmRoute = {
  /** The firm slug, such as harbor-ridge. */
  slug: string;
  /** The environment key suffix, such as HARBOR_RIDGE. */
  keySuffix: string;
  configurationId: string | null;
  phoneNumber: string | null;
};

export type RoutingTable = {
  routes: readonly FirmRoute[];
  /** Problems found while building the table. Any problem refuses every event. */
  problems: readonly string[];
};

export type RoutingRefusal =
  | "table_invalid"
  | "no_identifier"
  | "unknown_configuration"
  | "unknown_number"
  | "firms_disagree"
  | "firm_not_configured";

export type RoutingDecision = { kind: "routed"; route: FirmRoute } | { kind: "refused"; reason: RoutingRefusal };

export const CONFIGURATION_KEY_PREFIX = "TWILIO_CONVERSATION_CONFIGURATION_ID_";
export const PHONE_NUMBER_KEY_PREFIX = "TWILIO_PHONE_NUMBER_";

const KEY_SUFFIX = /^[A-Z0-9]+(?:_[A-Z0-9]+)*$/;

/** HARBOR_RIDGE becomes harbor-ridge. */
export const keySuffixToSlug = (suffix: string): string => suffix.toLowerCase().replace(/_/g, "-");

const valuesWithPrefix = (bindings: Readonly<Record<string, unknown>>, prefix: string): Map<string, string> =>
  new Map(
    Object.entries(bindings).flatMap(([key, value]) => {
      if (!key.startsWith(prefix) || typeof value !== "string" || value.trim().length === 0) return [];
      return [[key.slice(prefix.length), value.trim()] as const];
    }),
  );

const duplicatesOf = (values: Iterable<string>): string[] => {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) (seen.has(value) ? repeated : seen).add(value);
  return [...repeated];
};

export const buildRoutingTable = (bindings: Readonly<Record<string, unknown>>): RoutingTable => {
  const configurations = valuesWithPrefix(bindings, CONFIGURATION_KEY_PREFIX);
  const numbers = valuesWithPrefix(bindings, PHONE_NUMBER_KEY_PREFIX);
  const suffixes = [...new Set([...configurations.keys(), ...numbers.keys()])].sort();
  const problems: string[] = [];
  for (const suffix of suffixes) {
    if (!KEY_SUFFIX.test(suffix)) problems.push(`the key suffix ${suffix} is not in capitals with underscores`);
  }
  for (const [suffix, number] of numbers) {
    if (!E164_PATTERN.test(number)) problems.push(`${PHONE_NUMBER_KEY_PREFIX}${suffix} is not an E.164 number`);
  }
  if (duplicatesOf(configurations.values()).length > 0) problems.push("two firms share a Conversation Configuration id");
  if (duplicatesOf(numbers.values()).length > 0) problems.push("two firms share a phone number");
  return {
    routes: suffixes.map((suffix) => ({
      slug: keySuffixToSlug(suffix),
      keySuffix: suffix,
      configurationId: configurations.get(suffix) ?? null,
      phoneNumber: numbers.get(suffix) ?? null,
    })),
    problems,
  };
};

/** Whether an address is any firm's number. Used to skip the firms' own outbound messages. */
export const isFirmNumber = (table: RoutingTable, address: string): boolean =>
  table.routes.some((route) => route.phoneNumber === address);

/** Decides the firm from the event's configuration id and recipient numbers only. */
export const routeEvent = (
  table: RoutingTable,
  identifiers: Pick<InboundSmsEvent, "configurationId" | "recipientAddresses">,
): RoutingDecision => {
  if (table.problems.length > 0) return { kind: "refused", reason: "table_invalid" };
  const matched = new Set<FirmRoute>();
  if (identifiers.configurationId !== null) {
    const route = table.routes.find((candidate) => candidate.configurationId === identifiers.configurationId);
    if (!route) return { kind: "refused", reason: "unknown_configuration" };
    matched.add(route);
  }
  for (const address of identifiers.recipientAddresses) {
    const route = table.routes.find((candidate) => candidate.phoneNumber === address);
    if (!route) return { kind: "refused", reason: "unknown_number" };
    matched.add(route);
  }
  if (matched.size === 0) return { kind: "refused", reason: "no_identifier" };
  if (matched.size > 1) return { kind: "refused", reason: "firms_disagree" };
  const [route] = [...matched];
  if (!route || route.configurationId === null) return { kind: "refused", reason: "firm_not_configured" };
  return { kind: "routed", route };
};
