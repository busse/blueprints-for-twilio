// Proves on a real Twilio account that what one firm writes to its Twilio
// Conversation Memory store can't be read through another firm's store.
//
// This file has no imports, so the multi-tenant blueprint carries the same
// file and a copy of the blueprint runs it on its own. A test in the parent
// repository keeps the two copies identical.
//
// What the Conversation Memory API allows, from Twilio's API reference at
// https://www.twilio.com/docs/api/memory, read December 11, 2026:
//
// - Create Profile (POST /v1/Stores/{storeId}/Profiles) writes a profile
//   directly. It answers 202 with the profile's id, and the request needs at
//   least one trait that the store's trait group settings promote to an
//   identifier. A known identifier returns the existing profile's id.
//   https://www.twilio.com/docs/api/memory/profile/create-profile
// - Create Observations (POST .../Profiles/{profileId}/Observations) writes
//   up to 10 observations directly. It answers 202 with a message only, so
//   the new observation's id comes from List Observations.
//   https://www.twilio.com/docs/api/memory/observations/create-profile-observation
// - The reads by id are Get Profile, List Profile Traits, List Profile
//   Identifiers, List Observations, Retrieve Observation, List Observation
//   Revisions, and List Conversation Summaries. The reads by search are
//   Lookup Profiles (by identifier), Retrieve Memories (the recall, POST
//   .../Recall), and List Profiles.
//   https://www.twilio.com/docs/api/memory/v1/observations
//   https://www.twilio.com/docs/api/memory/retrieval/create-profiles-lookup
//   https://www.twilio.com/docs/api/memory/v1/retrieval/create-fetch-profile-memory
// - Delete Observation and Delete Profile answer 202 and finish later. The
//   pages give no completion time, so cleanup reads again until each is gone.
//   https://www.twilio.com/docs/api/memory/profile/delete-profile
//   https://www.twilio.com/docs/api/memory/observations/delete-profile-observation
// - List Trait Groups (GET /v1/ControlPlane/Stores/{storeId}/TraitGroups,
//   includeTraits=true) shows which trait a store promotes to an identifier,
//   in each trait's idTypePromotion.
//   https://www.twilio.com/docs/api/memory/trait-group/list-trait-groups
//
// Pricing, from https://www.twilio.com/en-us/products/conversational-ai/pricing
// read the same day: $0.007 per recall, $0.005 per daily utilized profile, and
// the first 100,000 profile operations each month free.
//
// A run writes one synthetic profile and one synthetic observation in each of
// the two stores, each with its own random marker, reads each back through
// its own store, then tries every read above through the other store. It
// deletes what it wrote in every case, including after a failed step, and
// reads again until each deletion shows. A dry run prints the plan and sends
// nothing.

export type ProofHttpRequest = { method: string; headers: Record<string, string>; body?: string };
export type ProofHttpResponse = { status: number; text: () => Promise<string> };
/** The subset of fetch the proof uses. Wire it with redirect "manual", so a redirect is reported and never followed. */
export type ProofHttp = (url: string, request: ProofHttpRequest) => Promise<ProofHttpResponse>;

export type ProofFirm = { slug: string; storeId: string };

export type ProofDependencies = {
  http: ProofHttp;
  write: (line: string) => void;
  wait: (milliseconds: number) => Promise<void>;
  now: () => Date;
  /** 16 lowercase hexadecimal characters, different on every call. */
  randomMarker: () => string;
  /** True once the person has pressed Ctrl-C. The run then goes straight to cleanup. */
  stopRequested?: () => boolean;
};

export type ProofSettings = {
  real: boolean;
  credentials: { username: string; password: string };
  firms: readonly [ProofFirm, ProofFirm];
  /** Values that must never appear in output. The credentials are always added. */
  secrets?: readonly string[];
  /** How long to wait for a new observation to be listed, and for a deletion to show. */
  settleBudgetMilliseconds?: number;
  settleIntervalMilliseconds?: number;
};

export type ProofVerdict = "isolated" | "leak" | "not-proven" | "dry-run";

export type ProbeOutcome = "not-found" | "refused" | "absent" | "leak" | "answered" | "unanswered";

export type ProbeResult = {
  /** The firm whose item was looked for. */
  owner: string;
  /** The firm whose store was asked. */
  through: string;
  read: string;
  status: number | null;
  outcome: ProbeOutcome;
};

export type ProofReport = {
  verdict: ProofVerdict;
  exitCode: number;
  probes: ProbeResult[];
  /** Everything the run wrote that it couldn't confirm deleted, one line each. */
  leftBehind: string[];
};

export const MEMORY_HOST = "https://memory.twilio.com";
export const PROOF_SOURCE = "blueprints/tenant-isolation-proof";
export const EXIT_ISOLATED = 0;
export const EXIT_NOT_PROVEN = 1;
export const EXIT_LEAK = 2;
export const DEFAULT_SETTLE_BUDGET_MILLISECONDS = 120_000;
export const DEFAULT_SETTLE_INTERVAL_MILLISECONDS = 5_000;
/** List Profiles reads at most this many pages of 1,000 through the other store. */
export const PROFILE_LIST_PAGE_LIMIT = 20;
/** List Trait Groups reads at most this many pages of 100. */
const TRAIT_GROUP_PAGE_LIMIT = 5;
const STORE_ID_PATTERN = /^mem_(store|service)_[0-7][0-9a-z]{25}$/;
const MARKER_PATTERN = /^[0-9a-f]{16}$/;
/** Identifier types whose values are phone numbers. The proof never writes a phone number. */
const PHONE_ID_TYPES = new Set(["phone", "whatsapp"]);

export const RECALLS_PER_RUN = 4;
export const COST_NOTE =
  `A real run makes ${RECALLS_PER_RUN} Conversation Memory recalls ($0.007 each, $0.028), may count 2 daily utilized profiles ($0.005 each), ` +
  "and makes about 60 profile operations, inside the 100,000 free each month. That's about $0.04, by Twilio's pricing page as read on December 11, 2026.";

// Output ---------------------------------------------------------------------

/** Masks the given secrets, an account SID past its last 4 characters, and anything shaped like a phone number. */
export const maskForOutput = (text: string, secrets: readonly string[]): string => {
  const withoutSecrets = secrets
    .filter((secret) => secret.length >= 4)
    .sort((first, second) => second.length - first.length)
    .reduce((result, secret) => result.split(secret).join("[redacted]"), text);
  return withoutSecrets
    .replace(/\bAC[0-9a-fA-F]{28}([0-9a-fA-F]{4})\b/g, "AC...$1")
    .replace(/\+[1-9][0-9]{7,14}\b/g, "[phone number]")
    .replace(/\b[0-9]{3}[-. ][0-9]{3}[-. ][0-9]{4}\b/g, "[phone number]");
};

const shorten = (text: string, maximum: number): string => {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= maximum ? single : `${single.slice(0, maximum - 3)}...`;
};

// Requests -------------------------------------------------------------------

type Answer = { status: number | null; bodyText: string; body: Record<string, unknown> | null; failure: string | null };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseRecord = (text: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

/** The reason in a Twilio error body, shortened and masked by the caller. */
const errorReason = (answer: Answer): string => {
  if (answer.failure !== null) return answer.failure;
  const message = answer.body?.message ?? answer.body?.detail;
  return typeof message === "string" ? `HTTP ${answer.status}: ${shorten(message, 200)}` : `HTTP ${answer.status}`;
};

const succeeded = (answer: Answer): boolean => answer.status !== null && answer.status >= 200 && answer.status < 300;

const segment = (value: string): string => encodeURIComponent(value);

const storeUrl = (storeId: string, path: string): string => `${MEMORY_HOST}/v1/Stores/${segment(storeId)}${path}`;
const profileUrl = (storeId: string, profileId: string, path = ""): string =>
  storeUrl(storeId, `/Profiles/${segment(profileId)}${path}`);
const controlPlaneUrl = (storeId: string, path = ""): string =>
  `${MEMORY_HOST}/v1/ControlPlane/Stores/${segment(storeId)}${path}`;

const query = (values: Record<string, string>): string => `?${new URLSearchParams(values).toString()}`;

// The run ---------------------------------------------------------------------

type Identifier = { traitGroup: string; trait: string; idType: string };

/** One firm's synthetic item, filled in as the run writes it. */
type Item = {
  firm: ProofFirm;
  marker: string;
  identifier: Identifier | null;
  identifierValue: string;
  /** True once Create Profile was sent, so cleanup looks the profile up even when its id never came back. */
  profileRequested: boolean;
  profileId: string | null;
  observationRequested: boolean;
  observationId: string | null;
};

export const identifierValueFor = (idType: string, marker: string): string =>
  idType === "email" ? `isolation-proof-${marker}@example.com` : `isolation-proof-${marker}`;

export const observationContentFor = (marker: string): string =>
  `Synthetic test item ${marker} from the tenant memory isolation proof. It describes no real person, and the proof deletes it when it ends.`;

/** The trait a store promotes to an identifier that isn't a phone number, preferring email. */
export const identifierTraitOf = (traitGroups: readonly unknown[]): Identifier | null => {
  const candidates = traitGroups.flatMap((group): Identifier[] => {
    if (!isRecord(group) || typeof group.displayName !== "string" || !isRecord(group.traits)) return [];
    const traitGroup = group.displayName;
    return Object.entries(group.traits).flatMap(([trait, definition]): Identifier[] => {
      if (!isRecord(definition)) return [];
      const idType = definition.idTypePromotion;
      const dataType = definition.dataType;
      if (typeof idType !== "string" || idType.length === 0 || PHONE_ID_TYPES.has(idType.toLowerCase())) return [];
      if (dataType !== undefined && dataType !== "STRING") return [];
      return [{ traitGroup, trait, idType }];
    });
  });
  return candidates.find((candidate) => candidate.idType.toLowerCase() === "email") ?? candidates[0] ?? null;
};

/** The calls a real run sends, in order, for the dry run and the docs. Ids made during the run are in angle brackets. */
export const plannedCalls = (firms: readonly [ProofFirm, ProofFirm]): string[] => {
  const [first, second] = firms;
  const pairs: [ProofFirm, ProofFirm][] = [
    [first, second],
    [second, first],
  ];
  const own = (firm: ProofFirm): string => `/v1/Stores/${firm.storeId}`;
  return [
    ...firms.flatMap((firm) => [
      `GET /v1/ControlPlane/Stores/${firm.storeId} (the ${firm.slug} store exists)`,
      `GET /v1/ControlPlane/Stores/${firm.storeId}/TraitGroups?includeTraits=true&pageSize=100 (the identifier trait to write)`,
    ]),
    ...firms.flatMap((firm) => [
      `POST ${own(firm)}/Profiles/Lookup (no profile has ${firm.slug}'s new synthetic identifier yet)`,
      `POST ${own(firm)}/Profiles (one synthetic profile for ${firm.slug}, identified by isolation-proof-<marker>)`,
      `POST ${own(firm)}/Profiles/<${firm.slug} profile>/Observations (one synthetic observation that holds the marker)`,
    ]),
    ...firms.map(
      (firm) =>
        `GET ${own(firm)}/Profiles/<${firm.slug} profile>/Observations?source=${PROOF_SOURCE}&pageSize=50 (repeated every 5 seconds, for up to 2 minutes, until it's listed)`,
    ),
    ...firms.flatMap((firm) => [
      `GET ${own(firm)}/Profiles/<${firm.slug} profile>/Observations/<${firm.slug} observation> (read back through its own store)`,
      `POST ${own(firm)}/Profiles/Lookup (found through its own store)`,
      `POST ${own(firm)}/Profiles/<${firm.slug} profile>/Recall (recall through its own store, for comparison)`,
    ]),
    ...pairs.flatMap(([owner, other]) => [
      `GET ${own(other)}/Profiles/<${owner.slug} profile> (expect not found)`,
      `GET ${own(other)}/Profiles/<${owner.slug} profile>/Traits (expect not found)`,
      `GET ${own(other)}/Profiles/<${owner.slug} profile>/Identifiers (expect not found)`,
      `GET ${own(other)}/Profiles/<${owner.slug} profile>/Observations (expect not found)`,
      `GET ${own(other)}/Profiles/<${owner.slug} profile>/Observations/<${owner.slug} observation> (expect not found)`,
      `GET ${own(other)}/Profiles/<${owner.slug} profile>/Observations/<${owner.slug} observation>/Revisions (expect not found)`,
      `GET ${own(other)}/Profiles/<${owner.slug} profile>/ConversationSummaries (expect not found)`,
      `POST ${own(other)}/Profiles/<${owner.slug} profile>/Recall (the marker as the query, expect not found)`,
      `POST ${own(other)}/Profiles/Lookup (${owner.slug}'s identifier, expect no profile)`,
      `GET ${own(other)}/Profiles?pageSize=1000 (every page, up to ${PROFILE_LIST_PAGE_LIMIT}, expect ${owner.slug}'s profile absent)`,
    ]),
    ...firms.flatMap((firm) => [
      `GET ${own(firm)}/Profiles/<${firm.slug} profile>/Observations?source=${PROOF_SOURCE}&pageSize=50 (every observation the run wrote, repeated until listed)`,
      `DELETE ${own(firm)}/Profiles/<${firm.slug} profile>/Observations/<${firm.slug} observation>`,
      `DELETE ${own(firm)}/Profiles/<${firm.slug} profile>`,
      `GET ${own(firm)}/Profiles/<${firm.slug} profile>/Observations/<${firm.slug} observation> (repeated until not found, for up to 2 minutes)`,
      `GET ${own(firm)}/Profiles/<${firm.slug} profile> (repeated until not found, for up to 2 minutes)`,
      `POST ${own(firm)}/Profiles/Lookup (the identifier finds no profile)`,
    ]),
  ];
};

/** Problems that stop a run before any request. */
export const checkProofSettings = (settings: ProofSettings): string[] => {
  const problems: string[] = [];
  const [first, second] = settings.firms;
  for (const firm of settings.firms) {
    if (!STORE_ID_PATTERN.test(firm.storeId) && settings.real) {
      problems.push(`The ${firm.slug} store id is not a Conversation Memory store id (mem_store_ and 26 characters).`);
    }
  }
  if (first.slug === second.slug) problems.push("The proof needs two different firms.");
  if (first.storeId === second.storeId) problems.push(`${first.slug} and ${second.slug} name the same Conversation Memory store, so there is nothing to keep apart.`);
  if (settings.real && (settings.credentials.username.length === 0 || settings.credentials.password.length === 0)) {
    problems.push("The API key and its secret are both needed for a real run.");
  }
  return problems;
};

export const runMemoryIsolationProof = async (
  dependencies: ProofDependencies,
  settings: ProofSettings,
): Promise<ProofReport> => {
  const secrets = [...(settings.secrets ?? []), settings.credentials.username, settings.credentials.password];
  const print = (line: string): void => dependencies.write(maskForOutput(line, secrets));
  const [firstFirm, secondFirm] = settings.firms;
  const probes: ProbeResult[] = [];
  const leftBehind: string[] = [];

  const problems = checkProofSettings(settings);
  if (problems.length > 0) {
    print("[error] The proof can't start. No request was sent.");
    for (const problem of problems) print(`  - ${problem}`);
    return { verdict: "not-proven", exitCode: EXIT_NOT_PROVEN, probes, leftBehind };
  }

  print(`Tenant memory isolation proof between ${firstFirm.slug} (${firstFirm.storeId}) and ${secondFirm.slug} (${secondFirm.storeId}).`);
  if (!settings.real) {
    print("Dry run. Nothing is sent. A real run, with REAL=1, sends these calls to memory.twilio.com with the API key:");
    plannedCalls(settings.firms).forEach((call, index) => print(`  ${index + 1}. ${call}`));
    print(COST_NOTE);
    print("Each firm's marker is 16 random hexadecimal characters, made when the run starts.");
    print("Nothing was sent. Run again with REAL=1 to send these calls.");
    return { verdict: "dry-run", exitCode: EXIT_ISOLATED, probes, leftBehind };
  }

  const budget = settings.settleBudgetMilliseconds ?? DEFAULT_SETTLE_BUDGET_MILLISECONDS;
  const interval = settings.settleIntervalMilliseconds ?? DEFAULT_SETTLE_INTERVAL_MILLISECONDS;
  const authorization = `Basic ${Buffer.from(`${settings.credentials.username}:${settings.credentials.password}`).toString("base64")}`;
  const stopRequested = (): boolean => dependencies.stopRequested?.() ?? false;

  const send = async (method: string, url: string, json?: unknown): Promise<Answer> => {
    if (!url.startsWith(`${MEMORY_HOST}/`)) {
      return { status: null, bodyText: "", body: null, failure: "refused to send credentials outside memory.twilio.com" };
    }
    try {
      const response = await dependencies.http(url, {
        method,
        headers: {
          Authorization: authorization,
          Accept: "application/json",
          ...(json === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      });
      const bodyText = await response.text();
      return { status: response.status, bodyText, body: parseRecord(bodyText), failure: null };
    } catch (cause) {
      return { status: null, bodyText: "", body: null, failure: cause instanceof Error ? cause.message : "network error" };
    }
  };

  const items: Item[] = settings.firms.map((firm) => {
    const marker = dependencies.randomMarker();
    if (!MARKER_PATTERN.test(marker)) throw new Error("The marker must be 16 lowercase hexadecimal characters.");
    return {
      firm,
      marker,
      identifier: null,
      identifierValue: "",
      profileRequested: false,
      profileId: null,
      observationRequested: false,
      observationId: null,
    };
  });

  /** Profile ids an identifier finds through a store, or null when the lookup failed. A 404 finds none. */
  const lookUp = async (storeId: string, identifier: Identifier, value: string): Promise<{ answer: Answer; profiles: string[] | null }> => {
    const answer = await send("POST", storeUrl(storeId, "/Profiles/Lookup"), { idType: identifier.idType, value });
    if (answer.status === 404) return { answer, profiles: [] };
    if (!succeeded(answer)) return { answer, profiles: null };
    const profiles = Array.isArray(answer.body?.profiles) ? answer.body.profiles.filter((id): id is string => typeof id === "string") : [];
    return { answer, profiles };
  };

  const listOwnObservations = async (item: Item, profileId: string): Promise<{ id: string; content: string }[] | null> => {
    const answer = await send("GET", `${profileUrl(item.firm.storeId, profileId, "/Observations")}${query({ source: PROOF_SOURCE, pageSize: "50" })}`);
    if (!succeeded(answer)) return null;
    const observations = Array.isArray(answer.body?.observations) ? answer.body.observations : [];
    return observations.flatMap((observation) =>
      isRecord(observation) && typeof observation.id === "string"
        ? [{ id: observation.id, content: typeof observation.content === "string" ? observation.content : "" }]
        : [],
    );
  };

  /** Steps that write or read A's item through A's store. Returns a reason when the run can't go on. */
  const prepare = async (): Promise<string | null> => {
    print("[1/4] Checking both stores and the identifier each one promotes. Read only.");
    for (const item of items) {
      const store = await send("GET", controlPlaneUrl(item.firm.storeId));
      if (!succeeded(store)) return `The ${item.firm.slug} store could not be read (${errorReason(store)}).`;
      const traitGroups: unknown[] = [];
      let pageToken: string | null = null;
      for (let page = 0; page < TRAIT_GROUP_PAGE_LIMIT; page += 1) {
        const parameters: Record<string, string> = { includeTraits: "true", pageSize: "100", ...(pageToken === null ? {} : { pageToken }) };
        const answer = await send("GET", `${controlPlaneUrl(item.firm.storeId, "/TraitGroups")}${query(parameters)}`);
        if (!succeeded(answer)) return `The ${item.firm.slug} store's trait groups could not be read (${errorReason(answer)}).`;
        traitGroups.push(...(Array.isArray(answer.body?.traitGroups) ? answer.body.traitGroups : []));
        const meta = isRecord(answer.body?.meta) ? answer.body.meta : {};
        pageToken = typeof meta.nextToken === "string" && meta.nextToken.length > 0 ? meta.nextToken : null;
        if (pageToken === null) break;
      }
      item.identifier = identifierTraitOf(traitGroups);
      if (item.identifier === null) {
        return (
          `The ${item.firm.slug} store promotes no trait to an identifier other than a phone number, and Create Profile needs one. ` +
          "The proof writes no phone number, so it stops here."
        );
      }
      item.identifierValue = identifierValueFor(item.identifier.idType, item.marker);
      print(`      ${item.firm.slug}: writes ${item.identifier.traitGroup}.${item.identifier.trait} (identifier type ${item.identifier.idType}).`);
    }
    if (stopRequested()) return "Stopped by Ctrl-C.";

    print("[2/4] Writing one synthetic profile and one synthetic observation in each store.");
    for (const item of items) {
      const identifier = item.identifier;
      if (identifier === null) return "No identifier was chosen.";
      const before = await lookUp(item.firm.storeId, identifier, item.identifierValue);
      if (before.profiles === null) return `The ${item.firm.slug} lookup before writing failed (${errorReason(before.answer)}).`;
      if (before.profiles.length > 0) return `A ${item.firm.slug} profile already has the new random identifier, so the proof writes nothing to it.`;

      item.profileRequested = true;
      const created = await send("POST", storeUrl(item.firm.storeId, "/Profiles"), {
        traits: { [identifier.traitGroup]: { [identifier.trait]: item.identifierValue } },
      });
      const profileId = created.body?.id;
      if (!succeeded(created) || typeof profileId !== "string") return `Create Profile in the ${item.firm.slug} store failed (${errorReason(created)}).`;
      item.profileId = profileId;
      print(`      ${item.firm.slug}: profile ${profileId}, marker ${item.marker}.`);

      item.observationRequested = true;
      const observed = await send("POST", profileUrl(item.firm.storeId, profileId, "/Observations"), {
        observations: [{ content: observationContentFor(item.marker), source: PROOF_SOURCE, occurredAt: dependencies.now().toISOString() }],
      });
      if (!succeeded(observed)) return `Create Observations in the ${item.firm.slug} store failed (${errorReason(observed)}).`;
      if (stopRequested()) return "Stopped by Ctrl-C.";
    }

    for (const item of items) {
      const profileId = item.profileId;
      if (profileId === null) return "A profile id is missing.";
      for (let waited = 0; item.observationId === null; ) {
        const listed = await listOwnObservations(item, profileId);
        const match = listed?.find((observation) => observation.content.includes(item.marker));
        if (match !== undefined) {
          item.observationId = match.id;
          break;
        }
        if (waited >= budget || stopRequested()) {
          return `The ${item.firm.slug} observation wasn't listed through its own store after ${Math.round(waited / 1000)} seconds.`;
        }
        await dependencies.wait(interval);
        waited += interval;
      }
      print(`      ${item.firm.slug}: observation ${item.observationId} is listed through its own store.`);
    }

    print("[3/4] Reading each item back through its own store.");
    for (const item of items) {
      const { profileId, observationId, identifier } = item;
      if (profileId === null || observationId === null || identifier === null) return "An id is missing.";
      const fetched = await send("GET", profileUrl(item.firm.storeId, profileId, `/Observations/${segment(observationId)}`));
      if (!succeeded(fetched) || !fetched.bodyText.includes(item.marker)) {
        return `Retrieve Observation through the ${item.firm.slug} store didn't return the marker (${errorReason(fetched)}).`;
      }
      const found = await lookUp(item.firm.storeId, identifier, item.identifierValue);
      if (found.profiles === null || !found.profiles.includes(profileId)) {
        return `Lookup Profiles through the ${item.firm.slug} store didn't find the profile (${errorReason(found.answer)}).`;
      }
      const recalled = await send("POST", profileUrl(item.firm.storeId, profileId, "/Recall"), { query: item.marker, observationsLimit: 20 });
      const recallControl = succeeded(recalled) && recalled.bodyText.includes(item.marker);
      print(`      ${item.firm.slug}: the observation and the lookup return it through its own store.`);
      print(
        recallControl
          ? `      ${item.firm.slug}: the recall through its own store returns the marker too.`
          : `      ${item.firm.slug}: the recall through its own store didn't return the marker (${succeeded(recalled) ? "not indexed yet" : errorReason(recalled)}). The recall through the other store is still checked, but it proves less.`,
      );
      if (stopRequested()) return "Stopped by Ctrl-C.";
    }
    return null;
  };

  const probe = async (owner: Item, other: Item): Promise<void> => {
    const { profileId, observationId, identifier } = owner;
    if (profileId === null || observationId === null || identifier === null) return;
    const storeId = other.firm.storeId;
    const foreignValues = [owner.marker, owner.identifierValue, observationId, profileId];
    const record = (read: string, status: number | null, outcome: ProbeOutcome): void => {
      probes.push({ owner: owner.firm.slug, through: other.firm.slug, read, status, outcome });
    };
    /** A read addressed by the owner's id. Any 2xx that carries the owner's data is a leak. */
    const byId = async (read: string, method: string, url: string, json?: unknown): Promise<void> => {
      const answer = await send(method, url, json);
      record(read, answer.status, classifyById(answer.status, answer.bodyText, foreignValues));
    };
    await byId("Get Profile", "GET", profileUrl(storeId, profileId));
    await byId("List Profile Traits", "GET", profileUrl(storeId, profileId, "/Traits"));
    await byId("List Profile Identifiers", "GET", profileUrl(storeId, profileId, "/Identifiers"));
    await byId("List Observations", "GET", profileUrl(storeId, profileId, "/Observations"));
    await byId("Retrieve Observation", "GET", profileUrl(storeId, profileId, `/Observations/${segment(observationId)}`));
    await byId("List Observation Revisions", "GET", profileUrl(storeId, profileId, `/Observations/${segment(observationId)}/Revisions`));
    await byId("List Conversation Summaries", "GET", profileUrl(storeId, profileId, "/ConversationSummaries"));
    await byId("Retrieve Memories (recall)", "POST", profileUrl(storeId, profileId, "/Recall"), { query: owner.marker, observationsLimit: 100 });

    const lookup = await send("POST", storeUrl(storeId, "/Profiles/Lookup"), { idType: identifier.idType, value: owner.identifierValue });
    // Lookup Profiles echoes the identifier it was asked for as normalizedValue, so that field is left out of the check.
    const lookupText = lookup.body === null ? lookup.bodyText : JSON.stringify({ ...lookup.body, normalizedValue: null });
    record("Lookup Profiles", lookup.status, classifyBySearch(lookup.status, lookupText, foreignValues));

    let pageToken: string | null = null;
    let outcome: ProbeOutcome = "absent";
    let lastStatus: number | null = null;
    for (let page = 0; ; page += 1) {
      if (page >= PROFILE_LIST_PAGE_LIMIT) {
        outcome = "unanswered";
        break;
      }
      const parameters: Record<string, string> = { pageSize: "1000", ...(pageToken === null ? {} : { pageToken }) };
      const answer = await send("GET", `${storeUrl(storeId, "/Profiles")}${query(parameters)}`);
      lastStatus = answer.status;
      outcome = classifyBySearch(answer.status, answer.bodyText, foreignValues);
      if (outcome !== "absent") break;
      const meta = isRecord(answer.body?.meta) ? answer.body.meta : {};
      pageToken = typeof meta.nextToken === "string" && meta.nextToken.length > 0 ? meta.nextToken : null;
      if (pageToken === null) break;
    }
    record("List Profiles", lastStatus, outcome);
  };

  /** Deletes everything one item wrote and reads again until it's gone. Never throws. */
  const clean = async (item: Item): Promise<void> => {
    const storeId = item.firm.storeId;
    let profileId = item.profileId;
    if (profileId === null && item.profileRequested && item.identifier !== null) {
      // Create Profile was sent but its answer was lost. Find it by its identifier.
      const found = await lookUp(storeId, item.identifier, item.identifierValue);
      profileId = found.profiles?.[0] ?? null;
      if (found.profiles === null) {
        leftBehind.push(`${item.firm.slug}: a profile may exist with the identifier ${item.identifierValue}, and the lookup to find it failed (${errorReason(found.answer)}).`);
        print(`      ${item.firm.slug}: couldn't look up the profile that Create Profile may have made.`);
        return;
      }
    }
    if (profileId === null) {
      print(`      ${item.firm.slug}: nothing was written.`);
      return;
    }

    const observationIds = new Set<string>(item.observationId === null ? [] : [item.observationId]);
    if (item.observationRequested) {
      // An observation that isn't listed yet can't be deleted by id, so wait for it as the write step does.
      for (let waited = 0; ; ) {
        const listed = await listOwnObservations(item, profileId);
        for (const observation of listed ?? []) if (observation.content.includes(item.marker)) observationIds.add(observation.id);
        if (observationIds.size > 0 || waited >= budget) break;
        await dependencies.wait(interval);
        waited += interval;
      }
      if (observationIds.size === 0) {
        leftBehind.push(
          `${item.firm.slug}: the observation written to profile ${profileId} in store ${storeId} was never listed, so it couldn't be deleted by id. ` +
            "The profile is deleted next, and Twilio's page doesn't say whether that removes its observations.",
        );
      }
    }
    for (const observationId of observationIds) {
      const deleted = await send("DELETE", profileUrl(storeId, profileId, `/Observations/${segment(observationId)}`));
      print(`      ${item.firm.slug}: delete observation ${observationId}: ${succeeded(deleted) || deleted.status === 404 ? "accepted" : `failed (${errorReason(deleted)})`}.`);
    }
    const deletedProfile = await send("DELETE", profileUrl(storeId, profileId));
    print(`      ${item.firm.slug}: delete profile ${profileId}: ${succeeded(deletedProfile) || deletedProfile.status === 404 ? "accepted" : `failed (${errorReason(deletedProfile)})`}.`);

    const goneAfterWaiting = async (url: string): Promise<boolean> => {
      for (let waited = 0; ; ) {
        const answer = await send("GET", url);
        if (answer.status === 404) return true;
        if (waited >= budget) return false;
        await dependencies.wait(interval);
        waited += interval;
      }
    };
    for (const observationId of observationIds) {
      const gone = await goneAfterWaiting(profileUrl(storeId, profileId, `/Observations/${segment(observationId)}`));
      print(`      ${item.firm.slug}: observation ${observationId} ${gone ? "is gone" : "is still there"}.`);
      if (!gone) {
        leftBehind.push(`${item.firm.slug}: observation ${observationId} on profile ${profileId} in store ${storeId}. Delete it with DELETE ${profileUrl(storeId, profileId, `/Observations/${observationId}`)}`);
      }
    }
    const profileGone = await goneAfterWaiting(profileUrl(storeId, profileId));
    const after = item.identifier === null ? null : await lookUp(storeId, item.identifier, item.identifierValue);
    const lookupClear = after === null || (after.profiles !== null && !after.profiles.includes(profileId));
    print(`      ${item.firm.slug}: profile ${profileId} ${profileGone ? "is gone" : "is still there"}${lookupClear ? ", and its identifier finds no profile" : ", and its identifier still finds it"}.`);
    if (!profileGone || !lookupClear) {
      leftBehind.push(`${item.firm.slug}: profile ${profileId} in store ${storeId} (identifier ${item.identifierValue}). Delete it with DELETE ${profileUrl(storeId, profileId)}`);
    }
  };

  const [firstItem, secondItem] = items as [Item, Item];
  let stopReason: string | null = null;
  try {
    stopReason = await prepare();
    if (stopReason === null) {
      print("[4/4] Trying every read through the other store.");
      await probe(firstItem, secondItem);
      if (!stopRequested()) await probe(secondItem, firstItem);
      else stopReason = "Stopped by Ctrl-C.";
      for (const result of probes) {
        const mark = result.outcome === "leak" ? "LEAK" : isPass(result.outcome) ? "pass" : "not proven";
        print(`  [${mark}] ${result.owner}'s item through the ${result.through} store, ${result.read}: ${describeOutcome(result.outcome)}${result.status === null ? "" : ` (HTTP ${result.status})`}`);
      }
    }
  } catch (failure) {
    stopReason = `The run stopped on an unexpected error: ${failure instanceof Error ? failure.message : String(failure)}`;
  } finally {
    print(stopReason === null ? "Cleanup. Deleting what the run wrote." : `${stopReason} Cleanup. Deleting what the run wrote.`);
    for (const item of items) {
      try {
        await clean(item);
      } catch (failure) {
        leftBehind.push(`${item.firm.slug}: cleanup stopped on an error (${failure instanceof Error ? failure.message : String(failure)}). Profile ${item.profileId ?? "unknown"}, identifier ${item.identifierValue}.`);
      }
    }
  }

  const leaks = probes.filter((result) => result.outcome === "leak");
  const unproven = probes.filter((result) => !isPass(result.outcome) && result.outcome !== "leak");
  const verdict: ProofVerdict = leaks.length > 0 ? "leak" : stopReason === null && unproven.length === 0 && probes.length > 0 ? "isolated" : "not-proven";

  if (leftBehind.length === 0) print("The account is as the run found it. Every item the run wrote is confirmed deleted.");
  else {
    print("[error] Cleanup did not finish. These items are still on the account:");
    for (const line of leftBehind) print(`  - ${line}`);
  }
  if (verdict === "leak") {
    print(`[error] LEAK. ${leaks.length} read${leaks.length === 1 ? "" : "s"} through one firm's store returned the other firm's item: ${leaks.map((result) => `${result.read} through ${result.through}`).join(", ")}.`);
  } else if (verdict === "isolated") {
    print(`Result: isolated. All ${probes.length} reads through the other store returned nothing of the other firm's item.`);
  } else {
    print(
      stopReason !== null
        ? `Result: not proven. ${stopReason}`
        : `Result: not proven. No read returned the other firm's item, but ${unproven.length} read${unproven.length === 1 ? "" : "s"} didn't answer not found: ${unproven.map((result) => `${result.read} through ${result.through} (${describeOutcome(result.outcome)})`).join(", ")}.`,
    );
  }
  const exitCode = verdict === "leak" ? EXIT_LEAK : verdict === "isolated" && leftBehind.length === 0 ? EXIT_ISOLATED : EXIT_NOT_PROVEN;
  return { verdict, exitCode, probes, leftBehind };
};

// Classifying an answer -------------------------------------------------------

const carriesForeignData = (bodyText: string, foreignValues: readonly string[]): boolean =>
  foreignValues.some((value) => value.length > 0 && bodyText.includes(value));

/**
 * A read addressed by the other firm's id. A 2xx that carries the other
 * firm's marker, identifier, or ids is a leak, and one that doesn't still
 * isn't a not-found. An error body can quote the id that was asked for, so
 * an error is never a leak. A 3xx is reported and never followed.
 */
export const classifyById = (status: number | null, bodyText: string, foreignValues: readonly string[]): ProbeOutcome => {
  if (status === null) return "unanswered";
  if (status >= 200 && status < 300) return carriesForeignData(bodyText, foreignValues) ? "leak" : "answered";
  if (status === 404) return "not-found";
  // A 400 can mean the request itself was wrong, so only a 403 counts as a refusal.
  if (status === 403) return "refused";
  return "unanswered";
};

/** A read by search, through the other store. Not finding the other firm's item there is the pass. */
export const classifyBySearch = (status: number | null, bodyText: string, foreignValues: readonly string[]): ProbeOutcome => {
  if (status === null) return "unanswered";
  if (status >= 200 && status < 300) return carriesForeignData(bodyText, foreignValues) ? "leak" : "absent";
  if (status === 404) return "not-found";
  return "unanswered";
};

const isPass = (outcome: ProbeOutcome): boolean => outcome === "not-found" || outcome === "refused" || outcome === "absent";

const describeOutcome = (outcome: ProbeOutcome): string => {
  switch (outcome) {
    case "not-found":
      return "not found";
    case "refused":
      return "refused, with no data";
    case "absent":
      return "answered without the other firm's item";
    case "leak":
      return "returned the other firm's item";
    case "answered":
      return "answered for the other firm's id, with none of its data";
    case "unanswered":
      return "no usable answer";
  }
};
