// The keys for this computer's database. The secret behind them is random
// and stays in .direct-stack, which git ignores.
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { PATHS } from "./settings";

const TEN_YEARS_IN_SECONDS = 10 * 365 * 24 * 60 * 60;

export const signingSecret = (): string => {
  if (!existsSync(PATHS.secret)) writeFileSync(PATHS.secret, randomBytes(32).toString("hex"), { mode: 0o600 });
  return readFileSync(PATHS.secret, "utf8").trim();
};

const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

export const roleKey = (role: "anon" | "service_role", secret: string, nowMs = Date.now()): string => {
  const issuedAt = Math.floor(nowMs / 1000);
  const content = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ iss: "direct-stack", role, iat: issuedAt, exp: issuedAt + TEN_YEARS_IN_SECONDS })}`;
  return `${content}.${createHmac("sha256", secret).update(content).digest("base64url")}`;
};
