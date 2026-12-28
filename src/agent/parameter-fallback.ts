// One rejected optional parameter must not end a turn. When a provider
// answers 400 with a message that names a parameter it doesn't support,
// and that parameter is one of the optional ones the adapter added (the
// reasoning settings), the adapter sends the same call once more without
// it, records that it did, and logs one line with the provider, the model,
// and the parameter's name. The log line holds no content: no prompt, no
// reply, no key. Any other 400 is still an error.

export type ParameterLogEntry = { event: "model.parameter_dropped"; provider: string; model: string; parameter: string; status: number };

/**
 * The core writes no logs of its own (test/agent/source.test.ts checks it),
 * so by default nothing is written here. The dropped parameter's name also
 * reaches the turn's receipt data (droppedParameters), which a host logs:
 * the voice and SMS channels add it to their turn_done lines. A host may pass a
 * logger to the model instead.
 */
export const defaultParameterLog = (_entry: ParameterLogEntry): void => undefined;

/** A parameter the adapter may drop, how an error message names it, and how to remove it. */
export type DroppableParameter = {
  /** The name to record, such as output_config.effort. */
  name: string;
  /** Matches an error message that names this parameter. */
  named: RegExp;
  present: (body: Record<string, unknown>) => boolean;
  without: (body: Record<string, unknown>) => Record<string, unknown>;
};

const UNSUPPORTED = /\b(does not|doesn't|do not|cannot) (support|accept)\b|\bnot supported\b|\bunsupported\b|\bextra inputs are not permitted\b|\bunrecognized\b|\bunknown (parameter|field|argument)\b|\bnot allowed\b|\bnot (a )?valid (parameter|field)\b/i;

/** The parameter a 400 names as unsupported, when the request carried it, or null. */
export const droppableParameterIn = (
  status: number,
  message: string,
  body: Record<string, unknown>,
  candidates: readonly DroppableParameter[],
): DroppableParameter | null => {
  if (status !== 400 || !UNSUPPORTED.test(message)) return null;
  return candidates.find((candidate) => candidate.named.test(message) && candidate.present(body)) ?? null;
};

export const logParameterDropped = (log: (entry: ParameterLogEntry) => void, entry: Omit<ParameterLogEntry, "event">): void => {
  try {
    log({ event: "model.parameter_dropped", ...entry });
  } catch {
    // Logging never ends a call.
  }
};

/** The Anthropic adapter's optional reasoning fields. */
export const ANTHROPIC_DROPPABLE: readonly DroppableParameter[] = [
  {
    name: "output_config.effort",
    named: /\beffort\b|\boutput_config\b/i,
    present: (body) => body["output_config"] !== undefined,
    without: ({ output_config: _removed, ...rest }) => rest,
  },
  {
    name: "thinking",
    named: /\bthinking\b/i,
    present: (body) => body["thinking"] !== undefined,
    without: ({ thinking: _removed, ...rest }) => rest,
  },
];

/** The OpenAI-compatible adapter's optional reasoning field. */
export const OPENAI_COMPATIBLE_DROPPABLE: readonly DroppableParameter[] = [
  {
    name: "reasoning_effort",
    named: /\breasoning_effort\b|\breasoning effort\b/i,
    present: (body) => body["reasoning_effort"] !== undefined,
    without: ({ reasoning_effort: _removed, ...rest }) => rest,
  },
];
