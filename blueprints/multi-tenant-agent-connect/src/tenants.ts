// Tenant routing. The firm a text message belongs to comes only from
// server-side configuration: the firm number the message was sent to (the
// called number), looked up in a table built from the Worker's environment.
// When the event also carries a Conversation Configuration id, it has to
// name the same firm. Nothing the sender wrote is read here. The message
// text never reaches this module.
//
// The table comes from these keys, one set per firm:
//
//   TWILIO_PHONE_NUMBER_<FIRM>                    the firm's number, the routing key
//   TWILIO_CONVERSATION_CONFIGURATION_ID_<FIRM>   the firm's Conversation Orchestrator configuration
//
// <FIRM> is the firm slug in capitals with hyphens as underscores, so
// TWILIO_PHONE_NUMBER_JUNIPER_ROW belongs to the firm whose slug is
// juniper-row. The tenant session checks that slug against the database.
//
// Every rule fails closed:
// 1. A table with a problem (a malformed key or number, or a number or
//    configuration shared by two firms) routes nothing.
// 2. The event must carry exactly one firm number we know.
// 3. A configuration id on the event must belong to that same firm.
// 4. The firm must have a configuration id, since that is what its Agent
//    Connect instance, and so its Conversation Memory store, is built from.

export type TenantRoute = {
  /** The firm slug, such as juniper-row. */
  slug: string;
  /** The environment key suffix, such as JUNIPER_ROW. */
  keySuffix: string;
  phoneNumber: string | null;
  configurationId: string | null;
};

export type TenantTable = { routes: readonly TenantRoute[]; problems: readonly string[] };

export type RoutingRefusal =
  | "table_invalid"
  | "no_firm_number"
  | "unknown_number"
  | "several_firm_numbers"
  | "configuration_mismatch"
  | "firm_not_configured";

export type RoutingDecision = { kind: "routed"; route: TenantRoute } | { kind: "refused"; reason: RoutingRefusal };

export const PHONE_NUMBER_KEY_PREFIX = "TWILIO_PHONE_NUMBER_";
export const CONFIGURATION_KEY_PREFIX = "TWILIO_CONVERSATION_CONFIGURATION_ID_";
export const E164_PATTERN = /^\+[1-9][0-9]{7,14}$/;

const KEY_SUFFIX = /^[A-Z0-9]+(?:_[A-Z0-9]+)*$/;

/** JUNIPER_ROW becomes juniper-row. */
export const keySuffixToSlug = (suffix: string): string => suffix.toLowerCase().replace(/_/g, "-");

const valuesWithPrefix = (bindings: Readonly<Record<string, unknown>>, prefix: string): Map<string, string> =>
  new Map(
    Object.entries(bindings).flatMap(([key, value]) =>
      key.startsWith(prefix) && typeof value === "string" && value.trim() !== "" ? [[key.slice(prefix.length), value.trim()] as const] : [],
    ),
  );

const hasDuplicates = (values: Iterable<string>): boolean => {
  const list = [...values];
  return new Set(list).size !== list.length;
};

export const buildTenantTable = (bindings: Readonly<Record<string, unknown>>): TenantTable => {
  const numbers = valuesWithPrefix(bindings, PHONE_NUMBER_KEY_PREFIX);
  const configurations = valuesWithPrefix(bindings, CONFIGURATION_KEY_PREFIX);
  const suffixes = [...new Set([...numbers.keys(), ...configurations.keys()])].sort();
  const problems: string[] = [];
  for (const suffix of suffixes) {
    if (!KEY_SUFFIX.test(suffix)) problems.push(`the key suffix ${suffix} is not in capitals with underscores`);
  }
  for (const [suffix, number] of numbers) {
    if (!E164_PATTERN.test(number)) problems.push(`${PHONE_NUMBER_KEY_PREFIX}${suffix} is not an E.164 number`);
  }
  if (hasDuplicates(numbers.values())) problems.push("two firms share a phone number");
  if (hasDuplicates(configurations.values())) problems.push("two firms share a Conversation Configuration id");
  return {
    routes: suffixes.map((suffix) => ({
      slug: keySuffixToSlug(suffix),
      keySuffix: suffix,
      phoneNumber: numbers.get(suffix) ?? null,
      configurationId: configurations.get(suffix) ?? null,
    })),
    problems,
  };
};

/** Whether an address is one of the firms' numbers. A firm's own outbound message is never a turn. */
export const isFirmNumber = (table: TenantTable, address: string): boolean => table.routes.some((route) => route.phoneNumber === address);

/** Decides the firm from the called number and, when present, the configuration id. Never from the message. */
export const routeToTenant = (
  table: TenantTable,
  identifiers: { calledNumbers: readonly string[]; configurationId: string | null },
): RoutingDecision => {
  if (table.problems.length > 0) return { kind: "refused", reason: "table_invalid" };
  const called = [...new Set(identifiers.calledNumbers)];
  if (called.length === 0) return { kind: "refused", reason: "no_firm_number" };
  if (called.length > 1) return { kind: "refused", reason: "several_firm_numbers" };
  const route = table.routes.find((candidate) => candidate.phoneNumber === called[0]);
  if (!route) return { kind: "refused", reason: "unknown_number" };
  if (route.configurationId === null) return { kind: "refused", reason: "firm_not_configured" };
  if (identifiers.configurationId !== null && identifiers.configurationId !== route.configurationId) {
    return { kind: "refused", reason: "configuration_mismatch" };
  }
  return { kind: "routed", route };
};
