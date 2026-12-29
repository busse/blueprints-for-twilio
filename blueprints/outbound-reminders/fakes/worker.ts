// The fake-backed Worker for `make dev` and the tests: the blueprint's own
// Worker and Durable Object, unchanged, with the fake Twilio installed
// first, the fictional values from values.ts as its environment, a model
// that counts its calls, and no wait for a goodbye that nobody hears. It adds one route that only this build has.
// Never deployed.
//
//   GET /fake/records   The calls the Worker asked Twilio to place, every other Twilio request, and how many times the model was asked
import "./install-fake-twilio";

import { ruleBasedIntentModel, type IntentModel } from "../src/rescheduling";
import { createWorker, type WorkerBindings } from "../src/worker";
import { fakeTwilioRecords } from "./twilio";
import { localBindings } from "./values";

const modelCalls: string[] = [];

/** The rule-based model, counted, so a test can show no model ran before the customer confirmed who they are. */
const countingModel: IntentModel = async (message) => {
  modelCalls.push(message.slice(0, 40));
  return ruleBasedIntentModel(message);
};

const built = createWorker({ model: countingModel, closing: () => 100, isOpeningHeard: true, optOutRetryMilliseconds: 300 });

const withLocalValues = (bindings: WorkerBindings): WorkerBindings => ({ ...localBindings(), ...bindings });

export const CallSessionObject = class extends built.CallSessionObject {
  constructor(state: DurableObjectState, bindings: WorkerBindings) {
    super(state, withLocalValues(bindings));
  }
};

export default {
  fetch: (request: Request, bindings: WorkerBindings): Promise<Response> => {
    if (new URL(request.url).pathname === "/fake/records") {
      return Promise.resolve(new Response(JSON.stringify({ ...fakeTwilioRecords(), modelCalls: modelCalls.length }), { headers: { "content-type": "application/json" } }));
    }
    return built.worker.fetch(request, withLocalValues(bindings));
  },
  scheduled: (controller: ScheduledController, bindings: WorkerBindings): Promise<void> => built.worker.scheduled(controller, withLocalValues(bindings)),
} satisfies ExportedHandler<WorkerBindings>;
