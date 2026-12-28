// Tenant routing for a phone call. The rule is the SMS channel's: the firm
// comes only from server-side configuration. Here that's the number that
// was called (`To` in the signed incoming-call webhook), looked up in the
// same routing table the SMS channel builds (src/channels/sms/routing.ts).
// Nothing the caller says is read here, and the call's audio never reaches
// this module.
//
// The caller's number (`From`) identifies the policyholder within the
// routed firm only. It never picks the firm.

import { E164_PATTERN } from "../sms/inbound-event";
import { isFirmNumber, routeEvent, type FirmRoute, type RoutingRefusal, type RoutingTable } from "../sms/routing";
import { CALL_SID_PATTERN } from "./paths";

export type IncomingCall = {
  callSid: string;
  accountSid: string;
  /** The firm number that was called. */
  calledNumber: string;
  /** The caller's number, which identifies the policyholder within the firm. */
  callerNumber: string;
};

export type CallReading =
  | { kind: "call"; call: IncomingCall }
  | { kind: "invalid"; reason: "call_sid" | "account" | "called_number" | "caller_number" | "not_inbound" };

/** Reads the fields the channel acts on from a signed incoming-call form. */
export const readIncomingCall = (fields: Readonly<Record<string, string>>, accountSid: string): CallReading => {
  const callSid = fields["CallSid"] ?? "";
  if (!CALL_SID_PATTERN.test(callSid)) return { kind: "invalid", reason: "call_sid" };
  // Defense in depth behind the signature: the call must be on this account.
  if (accountSid.length === 0 || fields["AccountSid"] !== accountSid) return { kind: "invalid", reason: "account" };
  const direction = fields["Direction"];
  if (direction !== undefined && direction !== "inbound") return { kind: "invalid", reason: "not_inbound" };
  const calledNumber = fields["To"] ?? "";
  if (!E164_PATTERN.test(calledNumber)) return { kind: "invalid", reason: "called_number" };
  // Withheld or unknown caller ids arrive as words or short codes. With no
  // number there's no policyholder to look up, so the call is refused.
  const callerNumber = fields["From"] ?? "";
  if (!E164_PATTERN.test(callerNumber)) return { kind: "invalid", reason: "caller_number" };
  return { kind: "call", call: { callSid, accountSid, calledNumber, callerNumber } };
};

export type CallRoutingDecision =
  | { kind: "routed"; route: FirmRoute }
  | { kind: "refused"; reason: RoutingRefusal | "caller_is_a_firm_number" };

/**
 * Routes by the called number only, through the SMS channel's routeEvent,
 * so every rule there applies: a table with problems routes nothing, an
 * unknown number is refused, and a firm with no Conversation Configuration
 * id is refused.
 */
export const routeCall = (table: RoutingTable, call: IncomingCall): CallRoutingDecision => {
  if (isFirmNumber(table, call.callerNumber)) return { kind: "refused", reason: "caller_is_a_firm_number" };
  return routeEvent(table, { configurationId: null, recipientAddresses: [call.calledNumber] });
};
