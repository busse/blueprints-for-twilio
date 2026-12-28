// Runs setup steps in order. A step whose variables are already in .env is
// skipped, which makes a second run a no-op. A step's values are written to
// .env as soon as it succeeds, so a run that stops partway can resume.
import { parseEnvironment, updateEnvironment, type EnvironmentStore, type EnvironmentValues } from "./environment-file";
import type { Logger } from "./output";
import { isTermsNotAcceptedError } from "./twilio-api";

export type SetupStep = {
  /** What the step does, as an imperative: "Create the API key". */
  name: string;
  /** The kind of resource the step creates, such as "Conversation Memory store". */
  resourceType: string;
  /** The name the step sends to Twilio. A step already done keeps whatever name it has. */
  resourceName: string;
  /** The step counts as done when every one of these is set in .env. */
  savedVariables: readonly string[];
  /** The variable whose value is printed after the step. Leave it out when the value is a credential. */
  printableVariable?: string;
  /** Creates the resource and returns the values to save. */
  create: (environment: EnvironmentValues) => Promise<EnvironmentValues>;
};

export type StepRunOptions = { store: EnvironmentStore; logger: Logger; dryRun: boolean };

export const stepIsComplete = (step: SetupStep, environment: EnvironmentValues): boolean =>
  step.savedVariables.every((variable) => (environment[variable] ?? "") !== "");

const describeSaved = (step: SetupStep, environment: EnvironmentValues): string =>
  step.printableVariable === undefined
    ? "saved in .env"
    : `${step.printableVariable}=${environment[step.printableVariable] ?? ""}`;

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Returns 0 when every step is done or skipped, and 1 when a step fails. */
export const runSteps = async (steps: readonly SetupStep[], options: StepRunOptions): Promise<number> => {
  const { store, logger, dryRun } = options;
  for (const [index, step] of steps.entries()) {
    const label = `${index + 1}/${steps.length} ${step.name}`;
    const environment = parseEnvironment(store.read());
    if (stepIsComplete(step, environment)) {
      logger.step(`${label}: already done (${describeSaved(step, environment)}). Skipping.`);
      continue;
    }
    if (dryRun) {
      logger.step(
        `${label}: would run, name it ${step.resourceName} (${step.resourceName.length} characters), and save ${step.savedVariables.join(", ")} to .env.`,
      );
      continue;
    }
    logger.step(`${label}...`);
    try {
      const values = await step.create(environment);
      const updated = updateEnvironment(store, values);
      logger.info(`${label}: done (${describeSaved(step, updated)}).`);
    } catch (error) {
      logger.error(`${label} failed. ${errorMessage(error)}`);
      // The terms message already says what to do and to run the same command again.
      if (!isTermsNotAcceptedError(error)) {
        logger.error("The ids created before this step are saved in .env. Fix the problem, then run make setup-twilio again to continue.");
      }
      return 1;
    }
  }
  return 0;
};
