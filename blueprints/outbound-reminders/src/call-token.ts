// The single-use token that binds a Twilio Conversation Relay socket to its
// call. When the call's Durable Object answers the signed incoming-call
// webhook, it makes a random token, keeps only its SHA-256 digest, and puts
// the token in the socket URL inside the TwiML. Only Twilio, which received
// that TwiML, knows it. The object accepts one socket with it, within 60
// seconds, and refuses every other upgrade.

export const TOKEN_LIFETIME_MILLISECONDS = 60_000;

/** 32 random bytes, base64url, no padding. */
export const createCallToken = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export const digestOf = async (token: string): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));

export type IssuedToken = { digest: Uint8Array; expiresAtMilliseconds: number; used: boolean };

export type TokenCheck = "accepted" | "missing" | "wrong" | "used" | "expired" | "not_issued";

/** Checks a presented token. Marks it used only when it's accepted, so a wrong guess can't burn Twilio's token. */
export const checkCallToken = async (issued: IssuedToken | null, presented: string | null, nowMilliseconds: number): Promise<TokenCheck> => {
  if (!issued) return "not_issued";
  if (!presented) return "missing";
  const digest = await digestOf(presented);
  let difference = digest.length ^ issued.digest.length;
  for (let index = 0; index < digest.length; index += 1) difference |= (digest[index] ?? 0) ^ (issued.digest[index] ?? 0);
  if (difference !== 0) return "wrong";
  if (issued.used) return "used";
  if (nowMilliseconds >= issued.expiresAtMilliseconds) return "expired";
  issued.used = true;
  return "accepted";
};
