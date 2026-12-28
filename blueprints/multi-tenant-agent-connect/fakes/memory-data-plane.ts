// An in-memory stand-in for the Twilio Conversation Memory calls the tenant
// memory isolation proof sends. It has no imports, so the multi-tenant
// blueprint carries the same file, and a test keeps the two copies identical.
//
// Paths, bodies, and status codes follow Twilio's Memory API reference
// (https://www.twilio.com/docs/api/memory), read December 11, 2026. Creates
// and deletes answer 202. Profiles, observations, and lookups are scoped to
// the store in the path, as the proof expects of the real service.
//
// Switches for the tests:
//
// - leakAcrossStores: profiles are found in any store, the bug the proof hunts.
// - failingDeletes: every DELETE answers 500, so cleanup can't finish.
// - pollsBeforeListed: how many list reads miss a new observation.
// - readsBeforeDeleted: how many reads still find a deleted item.

export type FakeMemoryRequest = { method: string; headers: Record<string, string>; body?: string };
export type FakeMemoryResponse = { status: number; text: () => Promise<string> };
export type FakeMemoryHttp = (url: string, request: FakeMemoryRequest) => Promise<FakeMemoryResponse>;

export type FakeMemoryCall = { method: string; url: string; body: string | undefined };

type FakeObservation = { id: string; content: string; source: string; occurredAt: string; listReadsLeft: number; deleted: boolean; readsLeft: number };
type FakeProfile = { id: string; storeId: string; traits: Record<string, Record<string, unknown>>; identifiers: { idType: string; value: string }[]; observations: Map<string, FakeObservation>; deleted: boolean; readsLeft: number };

export type FakeMemoryOptions = {
  /** Store ids the fake knows, with each one's trait groups as List Trait Groups returns them. */
  stores: Record<string, unknown[]>;
  /** Returns false to answer 401. Defaults to accepting any Basic credential. */
  authorize?: (authorization: string) => boolean;
  /** Answers calls to other hosts. Defaults to 500. */
  otherHosts?: FakeMemoryHttp;
};

export type FakeMemory = {
  http: FakeMemoryHttp;
  calls: FakeMemoryCall[];
  profiles: Map<string, FakeProfile>;
  leakAcrossStores: boolean;
  failingDeletes: boolean;
  pollsBeforeListed: number;
  readsBeforeDeleted: number;
  /** Profiles and observations still present and not deleted. */
  remaining: () => { profiles: number; observations: number };
};

/** A Contact trait group whose email trait is promoted to the email identifier, as in Twilio's examples. */
export const CONTACT_TRAIT_GROUP = {
  displayName: "Contact",
  version: 1,
  traits: {
    email: { dataType: "STRING", idTypePromotion: "email" },
    phone: { dataType: "STRING", idTypePromotion: "phone" },
    firstName: { dataType: "STRING" },
  },
};

/** The documented id shape: a prefix, a digit from 0 to 7, then 25 characters. */
const ttid = (prefix: string, counter: number): string => `${prefix}0${String(counter).padStart(25, "0")}`;

const answer = (status: number, body?: unknown): FakeMemoryResponse => ({
  status,
  text: async () => (body === undefined ? "" : JSON.stringify(body)),
});

const notFound = (): FakeMemoryResponse => answer(404, { code: 20404, message: "Not Found", more_info: "https://www.twilio.com/docs/errors/20404", status: 404 });

export const createFakeMemory = (options: FakeMemoryOptions): FakeMemory => {
  let counter = 0;
  const fake: FakeMemory = {
    calls: [],
    profiles: new Map(),
    leakAcrossStores: false,
    failingDeletes: false,
    pollsBeforeListed: 1,
    readsBeforeDeleted: 1,
    remaining: () => {
      const live = [...fake.profiles.values()].filter((profile) => !profile.deleted);
      const observations = [...fake.profiles.values()].flatMap((profile) => [...profile.observations.values()]).filter((observation) => !observation.deleted);
      return { profiles: live.length, observations: observations.length };
    },
    http: async (url, request) => {
      fake.calls.push({ method: request.method, url, body: request.body });
      const parsed = new URL(url);
      if (parsed.hostname !== "memory.twilio.com") {
        return options.otherHosts === undefined ? answer(500, { message: `The fake has no route for ${url}` }) : options.otherHosts(url, request);
      }
      const authorization = request.headers.Authorization ?? "";
      const authorized = authorization.startsWith("Basic ") && (options.authorize?.(authorization) ?? true);
      if (!authorized) return answer(401, { code: 20003, message: "Authenticate", status: 401 });
      return route(request.method, parsed, request.body);
    },
  };

  const knownStore = (storeId: string): boolean => Object.hasOwn(options.stores, storeId);

  /** A profile as a read through this store sees it, after any pending deletion. */
  const visibleProfile = (storeId: string, profileId: string): FakeProfile | null => {
    const profile = fake.profiles.get(profileId);
    if (profile === undefined || (profile.storeId !== storeId && !fake.leakAcrossStores)) return null;
    if (profile.deleted) {
      if (profile.readsLeft <= 0) return null;
      profile.readsLeft -= 1;
    }
    return profile;
  };

  const visibleObservation = (profile: FakeProfile, observationId: string): FakeObservation | null => {
    const observation = profile.observations.get(observationId);
    if (observation === undefined) return null;
    if (observation.deleted) {
      if (observation.readsLeft <= 0) return null;
      observation.readsLeft -= 1;
    }
    return observation;
  };

  const profilesWith = (storeId: string, idType: string, value: string): string[] =>
    [...fake.profiles.values()]
      .filter((profile) => !profile.deleted && (profile.storeId === storeId || fake.leakAcrossStores))
      .filter((profile) => profile.identifiers.some((identifier) => identifier.idType === idType && identifier.value === value))
      .map((profile) => profile.id);

  const observationView = (observation: FakeObservation) => ({
    id: observation.id,
    content: observation.content,
    source: observation.source,
    occurredAt: observation.occurredAt,
    createdAt: observation.occurredAt,
    updatedAt: observation.occurredAt,
    conversationIds: [],
  });

  const meta = (key: string) => ({ key, pageSize: 50, nextToken: null, previousToken: null });

  const route = (method: string, url: URL, bodyText: string | undefined): FakeMemoryResponse => {
    const path = url.pathname;
    const body = (bodyText === undefined ? {} : JSON.parse(bodyText)) as Record<string, unknown>;

    const controlPlane = /^\/v1\/ControlPlane\/Stores\/([^/]+)(\/TraitGroups)?$/.exec(path);
    if (controlPlane?.[1] !== undefined && method === "GET") {
      const storeId = controlPlane[1];
      if (!knownStore(storeId)) return notFound();
      if (controlPlane[2] === undefined) return answer(200, { id: storeId, displayName: "fake-store", status: "ACTIVE" });
      return answer(200, { traitGroups: options.stores[storeId], meta: meta("traitGroups") });
    }

    const store = /^\/v1\/Stores\/([^/]+)(\/.*)$/.exec(path);
    if (store?.[1] === undefined || store[2] === undefined) return answer(500, { message: `The fake has no route for ${method} ${path}` });
    const storeId = store[1];
    const rest = store[2];
    if (!knownStore(storeId)) return notFound();

    if (rest === "/Profiles" && method === "POST") {
      const traits = (body.traits ?? {}) as Record<string, Record<string, unknown>>;
      const identifiers = Object.entries(traits).flatMap(([group, values]) =>
        Object.entries(values).flatMap(([trait, value]) => {
          const definition = (options.stores[storeId] ?? [])
            .map((candidate) => candidate as { displayName?: string; traits?: Record<string, { idTypePromotion?: string }> })
            .find((candidate) => candidate.displayName === group)?.traits?.[trait];
          return definition?.idTypePromotion === undefined ? [] : [{ idType: definition.idTypePromotion, value: String(value) }];
        }),
      );
      if (identifiers.length === 0) return answer(400, { code: 20001, message: "At least one identifier trait is required", status: 400 });
      const existing = identifiers.flatMap((identifier) => profilesWith(storeId, identifier.idType, identifier.value))[0];
      if (existing !== undefined) return answer(202, { id: existing, message: "Profile resolved and accepted for processing." });
      counter += 1;
      const id = ttid("mem_profile_", counter);
      fake.profiles.set(id, { id, storeId, traits, identifiers, observations: new Map(), deleted: false, readsLeft: 0 });
      return answer(202, { id, message: "Profile resolved and accepted for processing." });
    }

    if (rest === "/Profiles/Lookup" && method === "POST") {
      return answer(200, { normalizedValue: String(body.value ?? ""), profiles: profilesWith(storeId, String(body.idType ?? ""), String(body.value ?? "")) });
    }

    if (rest === "/Profiles" && method === "GET") {
      const ids = [...fake.profiles.values()].filter((profile) => !profile.deleted && (profile.storeId === storeId || fake.leakAcrossStores)).map((profile) => profile.id);
      return answer(200, { profiles: ids, meta: meta("profiles") });
    }

    const profilePath = /^\/Profiles\/([^/]+)(\/.*)?$/.exec(rest);
    if (profilePath?.[1] === undefined) return answer(500, { message: `The fake has no route for ${method} ${path}` });
    const profileId = profilePath[1];
    const sub = profilePath[2] ?? "";

    if (method === "DELETE") {
      if (fake.failingDeletes) return answer(500, { code: 20500, message: "Internal Server Error", status: 500 });
      const profile = visibleProfile(storeId, profileId);
      if (profile === null) return notFound();
      if (sub === "") {
        profile.deleted = true;
        profile.readsLeft = fake.readsBeforeDeleted;
        for (const observation of profile.observations.values()) observation.deleted = true;
        return answer(202, { message: "Profile accepted for deletion." });
      }
      const observationMatch = /^\/Observations\/([^/]+)$/.exec(sub);
      const observation = observationMatch?.[1] === undefined ? undefined : profile.observations.get(observationMatch[1]);
      if (observation === undefined || observation.deleted) return notFound();
      observation.deleted = true;
      observation.readsLeft = fake.readsBeforeDeleted;
      return answer(202, { message: "Observation deletion accepted" });
    }

    const profile = visibleProfile(storeId, profileId);
    if (profile === null) return notFound();

    if (sub === "" && method === "GET") return answer(200, { id: profile.id, createdAt: "2026-12-11T00:00:00Z", traits: profile.traits });
    if (sub === "/Traits" && method === "GET") {
      const traits = Object.entries(profile.traits).flatMap(([traitGroup, values]) => Object.entries(values).map(([name, value]) => ({ name, value, traitGroup })));
      return answer(200, { traits, meta: meta("traits") });
    }
    if (sub === "/Identifiers" && method === "GET") {
      return answer(200, { identifiers: profile.identifiers.map((identifier) => ({ idType: identifier.idType, values: [identifier.value] })) });
    }
    if (sub === "/ConversationSummaries" && method === "GET") return answer(200, { summaries: [], meta: meta("summaries") });
    if (sub === "/Observations" && method === "POST") {
      const observations = Array.isArray(body.observations) ? (body.observations as Record<string, unknown>[]) : [];
      for (const observation of observations) {
        counter += 1;
        const id = ttid("mem_observation_", counter);
        profile.observations.set(id, {
          id,
          content: String(observation.content ?? ""),
          source: String(observation.source ?? ""),
          occurredAt: String(observation.occurredAt ?? ""),
          listReadsLeft: fake.pollsBeforeListed,
          deleted: false,
          readsLeft: 0,
        });
      }
      return answer(202, { message: "Observations creation accepted" });
    }
    if (sub === "/Observations" && method === "GET") {
      const source = url.searchParams.get("source");
      const listed = [...profile.observations.values()].filter((observation) => {
        if (observation.deleted || (source !== null && observation.source !== source)) return false;
        if (observation.listReadsLeft > 0) {
          observation.listReadsLeft -= 1;
          return false;
        }
        return true;
      });
      return answer(200, { observations: listed.map(observationView), meta: meta("observations") });
    }
    if (sub === "/Recall" && method === "POST") {
      const wanted = String(body.query ?? "");
      const found = [...profile.observations.values()].filter((observation) => !observation.deleted && observation.content.includes(wanted));
      return answer(200, { observations: found.map((observation) => ({ ...observationView(observation), score: 0.9 })), summaries: [], communications: [], meta: { queryTime: 12 } });
    }
    const observationPath = /^\/Observations\/([^/]+)(\/Revisions)?$/.exec(sub);
    if (observationPath?.[1] !== undefined && method === "GET") {
      const observation = visibleObservation(profile, observationPath[1]);
      if (observation === null) return notFound();
      if (observationPath[2] === undefined) return answer(200, observationView(observation));
      return answer(200, { revisions: [observationView(observation)], meta: meta("revisions") });
    }
    return answer(500, { message: `The fake has no route for ${method} ${path}` });
  };

  return fake;
};
