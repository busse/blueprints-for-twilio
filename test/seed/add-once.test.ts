import { describe, expect, it } from "vitest";

import { ADD_ONCE_ATTEMPTS, addOnce } from "../../src/seed/add-once";

const BAD_ANSWER = { error: { message: "An invalid response was received from the upstream server" }, status: 502 };
const ADDED = { error: null, status: 201 };

/** A table that holds one row, behind a gateway that gives the listed answers in order. */
const tableBehind = (answers: readonly { result: typeof BAD_ANSWER | typeof ADDED; written: boolean }[]) => {
  const state = { rows: 0, writes: 0, waits: [] as number[] };
  return {
    state,
    input: {
      context: "harbor-ridge: receipt 3 signals",
      exists: async () => state.rows > 0,
      add: async () => {
        const answer = answers[state.writes];
        if (!answer) throw new Error("the test has no answer for this write");
        state.writes += 1;
        if (answer.written) state.rows += 1;
        return answer.result;
      },
      wait: async (milliseconds: number) => void state.waits.push(milliseconds),
    },
  };
};

describe("addOnce", () => {
  it("adds nothing when the row is there", async () => {
    const { state, input } = tableBehind([]);
    state.rows = 1;
    await addOnce(input);
    expect(state.writes).toBe(0);
  });

  it("adds the row after one bad answer from the gateway", async () => {
    const { state, input } = tableBehind([
      { result: BAD_ANSWER, written: false },
      { result: ADDED, written: true },
    ]);
    await addOnce(input);
    expect(state).toEqual({ rows: 1, writes: 2, waits: [250] });
  });

  it("doesn't write again when the row was written before the answer was lost", async () => {
    const { state, input } = tableBehind([{ result: BAD_ANSWER, written: true }]);
    await addOnce(input);
    expect(state).toEqual({ rows: 1, writes: 1, waits: [250] });
  });

  it("stops with the gateway's own message after the last attempt", async () => {
    const { state, input } = tableBehind(Array.from({ length: ADD_ONCE_ATTEMPTS }, () => ({ result: BAD_ANSWER, written: false })));
    await expect(addOnce(input)).rejects.toThrow("harbor-ridge: receipt 3 signals: An invalid response was received from the upstream server");
    expect(state.writes).toBe(ADD_ONCE_ATTEMPTS);
  });

  it("stops at once when the database itself refuses the row", async () => {
    const { state, input } = tableBehind([{ result: { error: { message: "violates check constraint" }, status: 400 }, written: false }]);
    await expect(addOnce(input)).rejects.toThrow("violates check constraint");
    expect(state).toEqual({ rows: 0, writes: 1, waits: [] });
  });
});
