// Console output for the Twilio scripts. Every line passes through
// `redact` before it is written. Resource ids are printed as they are. The
// auth token, the API key secret, and anything shaped like a credential
// are masked.

export type WriteLine = (line: string) => void;

export type Output = {
  step: (current: number, total: number, message: string) => void;
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
  plain: (message: string) => void;
  /** Adds a value that must never appear in output, such as a new API key secret. */
  addSecret: (value: string) => void;
};

export const REDACTED = "[redacted]";

const CREDENTIAL_SHAPES: readonly RegExp[] = [
  // An Authorization header value.
  /\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{8,}/g,
  // A bare 32-character token, the shape of a Twilio auth token or API key secret.
  /(?<![A-Za-z0-9_])[A-Za-z0-9]{32}(?![A-Za-z0-9_])/g,
  // Credentials embedded in a URL.
  /\/\/[^/\s:@]+:[^/\s@]+@/g,
];

/** Masks every known secret and every credential-shaped string in the text. */
export const redact = (text: string, secrets: readonly string[]): string => {
  const withoutKnownSecrets = secrets
    .filter((secret) => secret.length >= 4)
    .sort((first, second) => second.length - first.length)
    .reduce((result, secret) => result.split(secret).join(REDACTED), text);
  return CREDENTIAL_SHAPES.reduce(
    (result, pattern) =>
      result.replace(pattern, (match) =>
        match.startsWith("//") ? `//${REDACTED}@` : REDACTED,
      ),
    withoutKnownSecrets,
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

export const createOutput = (write: WriteLine, initialSecrets: readonly string[]): Output => {
  const secrets = initialSecrets.filter((secret) => secret.length > 0);
  const emit = (line: string): void => write(redact(line, secrets));
  return {
    step: (current, total, message) => emit(`[${current}/${total}] ${message}`),
    info: (message) => emit(`      ${message}`),
    warn: (message) => emit(`[warning] ${message}`),
    error: (message) => emit(`[error] ${message}`),
    plain: (message) => emit(message),
    addSecret: (value) => {
      if (value.length > 0) secrets.push(value);
    },
  };
};
