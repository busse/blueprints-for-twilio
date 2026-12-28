// Shared by the tests and scripts/conversation.ts: the local stack's address
// and service role key, read from the Supabase CLI, a way to put the
// fictional business somewhere it's daytime or night now, and a webhook
// signer that plays Twilio's side with node:crypto, independently of the
// Worker's own check.

import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { FAKE_ACCOUNT_SID, BUSINESS_NUMBER, PUBLIC_HOST, SIGNING_KEY_ID, SIGNING_SECRET } from "../fakes/values";
import { createDatabase, type Database } from "../src/database";
import { localDateTime } from "../src/local-time";

export const blueprintRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export type LocalStack = { apiUrl: string; serviceRoleKey: string; anonKey: string };

/** The blueprint's own stack (ports 54480-54489). Throws with the fix when it isn't running. */
export const localStack = (): LocalStack => {
  let status: Record<string, string>;
  try {
    status = JSON.parse(execFileSync("supabase", ["status", "-o", "json"], { cwd: blueprintRoot, stdio: ["ignore", "pipe", "ignore"] }).toString()) as Record<string, string>;
  } catch {
    throw new Error("The local Supabase stack isn't running. Run make db-start, then try again.");
  }
  const apiUrl = status["API_URL"] ?? "";
  if (!apiUrl.endsWith(":54481")) throw new Error(`Expected this blueprint's stack on port 54481, found ${apiUrl}.`);
  return { apiUrl, serviceRoleKey: status["SERVICE_ROLE_KEY"] ?? "", anonKey: status["ANON_KEY"] ?? "" };
};

export const serviceDatabase = (stack: LocalStack): Database => createDatabase({ url: stack.apiUrl, serviceRoleKey: stack.serviceRoleKey });

/** Reads or changes a table directly with the service role, for test setup only. The Worker never does this. */
export const table = (stack: LocalStack) => {
  const headers = { apikey: stack.serviceRoleKey, authorization: `Bearer ${stack.serviceRoleKey}`, "content-type": "application/json" };
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${stack.apiUrl}/rest/v1/${path}`, { method, headers: { ...headers, prefer: "return=representation" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return (await response.json()) as Record<string, unknown>[];
  };
  return {
    select: (path: string) => send("GET", path),
    update: (path: string, values: Record<string, unknown>) => send("PATCH", path, values),
  };
};

/** Zones to move the business to. Between them, every hour of the day is the middle of the day somewhere. */
const ZONES = [
  "Pacific/Kiritimati", "Pacific/Auckland", "Australia/Sydney", "Asia/Tokyo", "Asia/Shanghai", "Asia/Kolkata",
  "Asia/Dubai", "Europe/Moscow", "Europe/Berlin", "Europe/London", "Atlantic/Azores", "America/Noronha",
  "America/Sao_Paulo", "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles",
  "America/Anchorage", "Pacific/Honolulu", "Pacific/Pago_Pago",
];

export const MIDDAY_HOURS = [10, 11, 12, 13, 14, 15, 16, 17, 18];
export const NIGHT_HOURS = [0, 1, 2, 3, 4, 5, 6];
export const EVENING_HOURS = [21, 22, 23];

/** A zone where it's one of these hours now and in 10 minutes, so the hour doesn't turn during a run. */
export const zoneWhereHourIs = (hours: readonly number[]): string => {
  const now = new Date();
  const soon = new Date(now.getTime() + 10 * 60_000);
  const zone = ZONES.find((candidate) => hours.includes(localDateTime(now, candidate).hour) && hours.includes(localDateTime(soon, candidate).hour));
  if (!zone) throw new Error(`no zone where the hour is one of ${hours.join(",")}`);
  return zone;
};

/**
 * Starts the local data again from supabase/seed.sql, then puts the
 * business in a zone where it's now the middle of the day, with quiet
 * hours that don't cover now. The contact rules are real, so the local path
 * moves the business rather than the clock.
 */
export const resetToDaytime = async (stack: LocalStack): Promise<string> => {
  await serviceDatabase(stack).call("demo_seed");
  const zone = zoneWhereHourIs(MIDDAY_HOURS);
  await table(stack).update("business_settings?id=eq.true", { time_zone: zone, quiet_hours_start: "03:00", quiet_hours_end: "03:01" });
  return zone;
};

const signatureHeaders = (data: string): Record<string, string> => ({
  "x-twilio-signature": createHmac("sha256", SIGNING_SECRET).update(data, "utf8").digest("base64"),
  "x-twilio-webhooks-signature-settings": `key=${SIGNING_KEY_ID},algorithm=HMAC_SHA256`,
});

/**
 * A voice form webhook as a tunnel delivers it: sent over http:// to the
 * given origin, signed over https:// on the public host, with the URL's
 * query and the sorted form fields, using the shared signing key.
 */
export const signedForm = (origin: string, pathAndQuery: string, fields: Record<string, string>, options: { signedPathAndQuery?: string } = {}) => {
  const data = Object.keys(fields)
    .sort()
    .reduce((signed, name) => signed + name + fields[name], `https://${PUBLIC_HOST}${options.signedPathAndQuery ?? pathAndQuery}`);
  return {
    url: `${origin}${pathAndQuery}`,
    init: { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...signatureHeaders(data) }, body: new URLSearchParams(fields).toString() },
  };
};

/** The fields Twilio posts for a reminder call it placed from the business's number. */
export const outboundCallFields = (callSid: string, customerPhone: string, extra: Record<string, string> = {}): Record<string, string> => ({
  AccountSid: FAKE_ACCOUNT_SID,
  CallSid: callSid,
  CallStatus: "in-progress",
  Direction: "outbound-api",
  From: BUSINESS_NUMBER,
  To: customerPhone,
  ...extra,
});
