// Stable ids for seeded rows. Each id is a name-based UUID (version 5,
// RFC 9562) of the row's seed key, so the same key gives the same id in
// every database and on every run. The seed gives these ids to the rows it
// writes directly: auth users, firms, offices, memberships, and
// territories. It uses only Web Crypto, so it runs in the Worker too.

/** The namespace for every seeded id. Fixed for good, since changing it changes every id. */
export const SEED_ID_NAMESPACE = "3f6f7b0e-5a7c-4c43-9a51-0c3b1d1b6a21";

const hexOf = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const bytesOfUuid = (uuid: string): Uint8Array => {
  const hex = uuid.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error(`not a UUID: ${uuid}`);
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
};

/** The version 5 UUID of a name in a namespace. */
export const uuidVersion5 = async (namespace: string, name: string): Promise<string> => {
  const nameBytes = new TextEncoder().encode(name);
  const input = new Uint8Array(16 + nameBytes.length);
  input.set(bytesOfUuid(namespace), 0);
  input.set(nameBytes, 16);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", input)).slice(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = hexOf(digest);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/**
 * The stable id of a seeded row, from its kind and its seed key parts, as
 * in seedId("membership", "harbor-ridge", "milo").
 */
export const seedId = (kind: string, ...keyParts: string[]): Promise<string> =>
  uuidVersion5(SEED_ID_NAMESPACE, [kind, ...keyParts].join("/"));
