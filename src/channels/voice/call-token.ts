// The token that binds a Conversation Relay socket to its call.
//
// When the call's Durable Object answers the incoming-call webhook, it makes
// a random token, keeps only its SHA-256 digest, and puts the token in the
// socket URL inside the TwiML it returns. Only whoever received that TwiML
// (Twilio, over the signed webhook) knows it. The object accepts one socket
// with that token, before it expires, and refuses every other upgrade.

/** 32 random bytes, base64url, no padding. */
export const createCallToken = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const digestOf = async (token: string): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));

/** Compares two digests in time that doesn't depend on where they differ. */
export const digestsMatch = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
};

export type IssuedToken = { digest: Uint8Array; expiresAtMs: number; used: boolean };

export type TokenCheck = "accepted" | "missing" | "wrong" | "expired" | "used" | "not_issued";

/**
 * Checks a presented token against the one issued. Marks it used only when
 * it's accepted, so a wrong guess can't burn Twilio's token.
 */
export const checkCallToken = async (
  issued: IssuedToken | null,
  presented: string | null,
  nowMs: number,
): Promise<TokenCheck> => {
  if (!issued) return "not_issued";
  if (!presented) return "missing";
  if (!digestsMatch(await digestOf(presented), issued.digest)) return "wrong";
  if (issued.used) return "used";
  if (nowMs >= issued.expiresAtMs) return "expired";
  issued.used = true;
  return "accepted";
};
