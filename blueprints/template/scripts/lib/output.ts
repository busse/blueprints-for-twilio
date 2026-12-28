// Console output for the setup scripts. Every line passes through
// maskSecrets before it is written, so a secret that reaches a message by
// mistake is replaced with asterisks.

/** Twilio resource ids that are safe to print: a two-letter prefix and 32 hex characters. */
const RESOURCE_IDENTIFIER = /^(AC|SK|PN|MG|IS|CA|SM)[0-9a-f]{32}$/;

/** Long unbroken runs of letters and digits look like keys or tokens. */
const TOKEN_LIKE = /\b[A-Za-z0-9]{32,}\b/g;

const MASK = "****";

/** Replaces each known secret, and anything that looks like a key or token, with ****. */
export const maskSecrets = (text: string, secrets: readonly string[]): string => {
  const withoutKnownSecrets = secrets
    .filter((secret) => secret.length >= 4)
    .reduce((current, secret) => current.split(secret).join(MASK), text);
  return withoutKnownSecrets.replace(TOKEN_LIKE, (candidate) =>
    RESOURCE_IDENTIFIER.test(candidate) ? candidate : MASK,
  );
};

export const ELLIPSIS = "...";

/**
 * Shortens text to at most `maximumLength` characters. A long text is cut
 * at the last space that fits and ends with three periods, so a word is
 * never cut in half unless the first word alone is too long. Runs of
 * whitespace become one space.
 */
export const shortenText = (text: string, maximumLength: number): string => {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maximumLength) return singleLine;
  const room = Math.max(0, maximumLength - ELLIPSIS.length);
  const lastSpace = singleLine.slice(0, room + 1).lastIndexOf(" ");
  const kept = lastSpace > 0 ? singleLine.slice(0, lastSpace) : singleLine.slice(0, room);
  return `${kept.replace(/[\s,.;:]+$/, "")}${ELLIPSIS}`;
};

export type Logger = {
  info: (message: string) => void;
  step: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

/** Builds a logger that masks every line. `secrets` is read on each call, so it can grow. */
export const createLogger = (write: (line: string) => void, secrets: () => readonly string[]): Logger => {
  const emit = (label: string) => (message: string) => write(maskSecrets(`[${label}] ${message}`, secrets()));
  return { info: emit("info"), step: emit("step"), warn: emit("warn"), error: emit("error") };
};
