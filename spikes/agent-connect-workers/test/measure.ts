// Local timing for the spike. Run `npm run measure` after `npm test` has
// built the bundle in .wrangler/test-bundle. Each run starts a fresh
// Miniflare instance, so every first request lands on a new isolate.
// These are numbers from one developer machine, with fake Twilio responses
// that return at once. They do not predict timings on Cloudflare.

import { buildInboundSmsWebhookPayload, FAKE_AUTH_TOKEN } from "../src/fixtures.js";
import { startSpikeWorker, type SpikeWorker } from "./spike-worker.js";
import { buildSignedJsonWebhook } from "./twilio-signing.js";

const RUN_COUNT = 5;
const WARM_REQUESTS_PER_RUN = 5;

const timeMilliseconds = async (action: () => Promise<unknown>): Promise<number> => {
  const startedAt = performance.now();
  await action();
  return performance.now() - startedAt;
};

const sendWebhook = async (worker: SpikeWorker, index: number): Promise<void> => {
  const rawBody = JSON.stringify(buildInboundSmsWebhookPayload("Timing message", `comm_measure_${index}`));
  const { url, signature } = buildSignedJsonWebhook("http://localhost/webhook", FAKE_AUTH_TOKEN, rawBody);
  const response = await worker.miniflare.dispatchFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-twilio-signature": signature },
    body: rawBody,
  });
  await response.text();
  if (response.status !== 200) throw new Error(`Webhook returned ${response.status}`);
};

const formatMilliseconds = (values: number[]): string => values.map((value) => value.toFixed(1)).join(", ");

const median = (values: number[]): number => {
  const sorted = [...values].sort((first, second) => first - second);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
};

const startupTimes: number[] = [];
const firstWebhookTimes: number[] = [];
const warmWebhookTimes: number[] = [];

for (let run = 0; run < RUN_COUNT; run += 1) {
  let worker: SpikeWorker | undefined;
  startupTimes.push(
    await timeMilliseconds(async () => {
      worker = await startSpikeWorker("true");
    }),
  );
  if (worker === undefined) throw new Error("Worker did not start");
  const startedWorker = worker;
  firstWebhookTimes.push(await timeMilliseconds(() => sendWebhook(startedWorker, 0)));
  for (let request = 1; request <= WARM_REQUESTS_PER_RUN; request += 1) {
    warmWebhookTimes.push(await timeMilliseconds(() => sendWebhook(startedWorker, request)));
  }
  await startedWorker.miniflare.dispose();
}

console.log("Local measurements, Miniflare on this machine, fake Twilio responses");
console.log(`Miniflare start to ready (ms): ${formatMilliseconds(startupTimes)} (median ${median(startupTimes).toFixed(1)})`);
console.log(
  `First webhook on a new isolate (ms): ${formatMilliseconds(firstWebhookTimes)} (median ${median(firstWebhookTimes).toFixed(1)})`,
);
console.log(
  `Later webhooks on the same isolate (ms): ${formatMilliseconds(warmWebhookTimes)} (median ${median(warmWebhookTimes).toFixed(1)})`,
);
