// Adds a row that must exist once, and tries again when the gateway in
// front of the database gives a bad answer. A failed answer doesn't say
// whether the row was written, so every attempt looks for the row first.
// Use it only where a check can find the row again. A write that can't be
// found again, such as an audited function that creates a record, must fail
// at the first bad answer instead of risking a second record.

type WriteResult = { error: { message: string } | null; status: number };

/** The gateway got no usable answer, so the database's own answer is unknown. */
const GATEWAY_FAILURES: readonly number[] = [502, 503, 504];

export const ADD_ONCE_ATTEMPTS = 3;

const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const addOnce = async (input: {
  context: string;
  exists: () => Promise<boolean>;
  add: () => PromiseLike<WriteResult>;
  wait?: (milliseconds: number) => Promise<void>;
}): Promise<void> => {
  const wait = input.wait ?? pause;
  for (let attempt = 1; ; attempt += 1) {
    if (await input.exists()) return;
    const { error, status } = await input.add();
    if (!error) return;
    if (attempt >= ADD_ONCE_ATTEMPTS || !GATEWAY_FAILURES.includes(status)) throw new Error(`${input.context}: ${error.message}`);
    await wait(attempt * 250);
  }
};
