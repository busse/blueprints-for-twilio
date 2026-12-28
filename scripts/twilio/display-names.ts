// The display name and description each resource would get from a fresh
// setup today, compared with what Twilio holds. update-webhooks uses the
// comparison to rename a resource whose name has drifted, for example after
// a firm's slug or PROJECT_NAME changed, and status uses it to say whether
// each name matches. These are pure functions, so tests need no HTTP.
//
// Which calls change a name after creation, from Twilio's API reference,
// read December 11, 2026:
//
// - Conversation Orchestrator configuration. "Update Configuration"
//   (https://www.twilio.com/docs/api/conversations/v2/configuration/update-configuration)
//   is PUT /v2/ControlPlane/Configurations/{id}. Its body takes
//   displayName ("A human-readable name for the configuration. Limited to
//   32 characters.", letters, digits, hyphens, underscores, and spaces) and
//   a required description of up to 512 characters. "Patch Configuration"
//   (.../configuration/patch-configuration) takes the same two fields as
//   PATCH. Both answer 202 with an operation. update-webhooks already sends
//   the PUT, so the name and description ride in that same request.
// - Conversation Memory store. "Update a Memory Store"
//   (https://www.twilio.com/docs/api/memory/v1/store/patch-store) is PATCH
//   /v1/ControlPlane/Stores/{storeId}. "Only the fields provided in the
//   request body will be updated." displayName matches ^[a-zA-Z0-9-]+$ and
//   is at most 64 characters. description is 1 to 128 characters. It
//   answers 202 with a statusUrl.
// - Conversation Intelligence configuration. "Update an Intelligence
//   Configuration"
//   (https://www.twilio.com/docs/api/intelligence/v3/configurations/update-configuration)
//   is PUT /v3/ControlPlane/Configurations/{id}. displayName is required,
//   1 to 128 characters, and description is optional. update-webhooks
//   already sends this PUT too.
//
// All three can be renamed in place. None has to be deleted and created
// again to get a new name.

import { valueOf, type EnvironmentValues } from "./env-file";
import { PROJECT_NAME_KEY, PROJECT_NAME_PATTERN, resourceNames } from "./firms";
import {
  conversationConfigurationDescription,
  intelligenceConfigurationDescription,
  memoryStoreDescription,
} from "./resource-bodies";

/** A display name and a description, as setup sends them. */
export type NameFields = { displayName: string; description: string };

/** What Twilio holds next to what a fresh setup would send. */
export type NameComparison = {
  current: { displayName: string | null; description: string | null };
  wanted: NameFields;
  nameMatches: boolean;
  descriptionMatches: boolean;
};

/**
 * The names a fresh setup would give the shared resource and each firm's
 * resources, or null when PROJECT_NAME is not a name setup accepts, since
 * then there is nothing to compare against.
 */
export const wantedNames = (values: EnvironmentValues) => {
  const projectName = valueOf(values, PROJECT_NAME_KEY);
  if (!PROJECT_NAME_PATTERN.test(projectName)) return null;
  const names = resourceNames(projectName);
  const fields = (displayName: string, description: (name: string) => string): NameFields => ({
    displayName,
    description: description(displayName),
  });
  return {
    intelligenceConfiguration: fields(names.intelligenceConfiguration, intelligenceConfigurationDescription),
    memoryStore: (slug: string) => fields(names.memoryStore(slug), memoryStoreDescription),
    conversationConfiguration: (slug: string) =>
      fields(names.conversationConfiguration(slug), conversationConfigurationDescription),
  };
};

/**
 * Every name update-webhooks would send, for the same length check setup
 * runs before it creates anything. Empty when PROJECT_NAME can't say.
 */
export const wantedNameList = (
  values: EnvironmentValues,
  firms: readonly string[],
): { resourceType: string; name: string }[] => {
  const wanted = wantedNames(values);
  if (wanted === null) return [];
  return [
    { resourceType: "Conversation Intelligence configuration", name: wanted.intelligenceConfiguration.displayName },
    ...firms.flatMap((slug) => [
      { resourceType: "Conversation Memory store", name: wanted.memoryStore(slug).displayName },
      { resourceType: "Conversation Configuration", name: wanted.conversationConfiguration(slug).displayName },
    ]),
  ];
};

const textField = (resource: Record<string, unknown>, field: string): string | null => {
  const value = resource[field];
  return typeof value === "string" ? value : null;
};

/** Compares a resource read back from Twilio with the name and description setup would send. */
export const compareNames = (resource: Record<string, unknown>, wanted: NameFields): NameComparison => {
  const current = { displayName: textField(resource, "displayName"), description: textField(resource, "description") };
  return {
    current,
    wanted,
    nameMatches: current.displayName === wanted.displayName,
    descriptionMatches: current.description === wanted.description,
  };
};

export const namesMatch = (comparison: NameComparison): boolean =>
  comparison.nameMatches && comparison.descriptionMatches;

/** Only the fields that differ, for a PATCH that leaves the rest alone. */
export const changedNameFields = (comparison: NameComparison): Partial<NameFields> => ({
  ...(comparison.nameMatches ? {} : { displayName: comparison.wanted.displayName }),
  ...(comparison.descriptionMatches ? {} : { description: comparison.wanted.description }),
});

const shownName = (name: string | null): string => (name === null || name.length === 0 ? "(no name)" : name);
const shownDescription = (description: string | null): string =>
  description === null ? "no description" : `the description "${description}"`;

/**
 * What update-webhooks says about one resource's name, in the same shape as
 * its other "until now" lines. `subject` names the resource, such as
 * "harbor-ridge: Conversation Memory store".
 */
export const nameChangeNote = (subject: string, comparison: NameComparison): string => {
  const { current, wanted } = comparison;
  if (namesMatch(comparison)) return `${subject} is already named ${wanted.displayName}, with the description setup gives it. Unchanged.`;
  if (!comparison.nameMatches) {
    const descriptionPart = comparison.descriptionMatches ? "" : ` Its description changes from ${shownDescription(current.description)} to "${wanted.description}".`;
    return `${subject} was named ${shownName(current.displayName)} until now. From this update, it is named ${wanted.displayName}.${descriptionPart}`;
  }
  return (
    `${subject} had ${shownDescription(current.description)} until now. ` +
    `From this update, its description is "${wanted.description}". Its name, ${wanted.displayName}, already matches.`
  );
};

/** What status prints about a resource's name. */
export const nameStatusNote = (comparison: NameComparison): string => {
  const named = `named ${shownName(comparison.current.displayName)}`;
  if (namesMatch(comparison)) return `${named}, which matches what setup creates today`;
  const differences = [
    ...(comparison.nameMatches ? [] : [`setup today names it ${comparison.wanted.displayName}`]),
    ...(comparison.descriptionMatches ? [] : ["its description differs from what setup gives it today"]),
  ];
  return `${named}, but ${differences.join(" and ")}. Run make update-webhooks DOMAIN=<host> to bring it in line`;
};

/** What status prints about a resource's name when PROJECT_NAME can't say what it should be. */
export const nameOnlyNote = (resource: Record<string, unknown>): string =>
  `named ${shownName(textField(resource, "displayName"))}. Set ${PROJECT_NAME_KEY} to check it against what setup creates`;
