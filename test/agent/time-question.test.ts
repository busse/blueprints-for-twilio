// A question about the inspection's time doesn't confirm it. On a real call
// on December 24, 2026, "Does my inspection time still work?" did.
import { describe, expect, it } from "vitest";

import { formatWhen, MESSAGES } from "../../src/agent/messages";
import { asksAboutOwnTime, asksWhetherTimeStillWorks, onlyAsks } from "../../src/agent/plain-intents";
import { spokenReplyFor } from "../../src/channels/voice/spoken-replies";
import { NOW, OWN, OWN_FIRM_ID, runTurn } from "./fixtures";

const WHEN = formatWhen(OWN.startsAt, "America/New_York");
const CONFIRM = { toolCalls: [{ name: "confirm_appointment", arguments: {} }] };

const ASKS_ABOUT_OWN_TIME = [
  "Does my inspection time still work?",
  "does my inspection time still work",
  "Hi, does that time still work for you?",
  "Is my appointment still on?",
  "Is my inspection confirmed?",
  "Am I still scheduled?",
  "What time is my inspection?",
  "When is my appointment again?",
  "Can you tell me what day my inspection is?",
];

const SAYS_MORE = [
  "Does my inspection time still work? Please confirm it.",
  "Yes, that time still works.",
  "Does Tuesday still work?",
  "Does my policy still work?",
  "Is my roof covered?",
  "Can I move my inspection?",
  "Is my inspection at 10 still on?",
  "That time still works",
];

describe("a question about the inspection's own time", () => {
  it.each(ASKS_ABOUT_OWN_TIME)("%j is read in code", (message) => expect(asksAboutOwnTime(message)).toBe(true));
  it.each(SAYS_MORE)("%j goes on as before", (message) => expect(asksAboutOwnTime(message)).toBe(false));

  it.each(ASKS_ABOUT_OWN_TIME)("%j writes nothing, even with a model that would confirm", async (message) => {
    const { result, world, scripted } = await runTurn(message, [CONFIRM]);
    expect(world.writes).toEqual([]);
    expect(scripted.requests).toHaveLength(0);
    expect(result.reply).toContain(`Your inspection is on ${WHEN}`);
    expect(result.reply).toMatch(/Would you like me to confirm it\?$/);
  });

  it("is confirmed by a plain yes on the next turn", async () => {
    const asked = await runTurn("Does my inspection time still work?", [CONFIRM]);
    const { result, world } = await runTurn("Yes, please.", [], { state: asked.result.nextState });
    expect(result.outcome).toBe("confirmed");
    expect(world.writes).toEqual([{ operation: "confirm", appointmentId: OWN.appointmentId }]);
  });

  it("asks first when the same message also asks to confirm", async () => {
    const { result, world } = await runTurn("Does my inspection time still work? Please confirm it.", [CONFIRM]);
    expect(result.reply).toMatch(/Would you like me to confirm it\?$/);
    expect(world.writes).toEqual([]);
  });

  it("asks a question a plain yes can answer", () => {
    expect(asksWhetherTimeStillWorks(MESSAGES.offerToConfirm(WHEN, "Corin Ashdown"), WHEN)).toBe(true);
  });

  it("is spoken on a call with the same offer, and the call goes on", async () => {
    const { result, world } = await runTurn("Does my inspection time still work?", [CONFIRM]);
    const found = await world.port.loadContext({ firmId: OWN_FIRM_ID, senderPhone: OWN.phone, now: NOW });
    if (found.kind !== "found") throw new Error("the fixture's caller has an inspection");
    const spoken = spokenReplyFor({ result, context: found.context, firmName: OWN.firmName });
    expect(spoken.text).toMatch(/^Your inspection is on .+\. Would you like me to confirm it\?$/);
    expect(spoken.endsCall).toBeNull();
  });
});

describe("a model that confirms for a message that only asks", () => {
  it.each(["Is the time we have good with the adjuster?", "Do I need to be home for it?", "Who is coming to look at the house?"])("%j writes nothing", async (message) => {
    expect(onlyAsks(message)).toBe(true);
    const { result, world } = await runTurn(message, [CONFIRM]);
    expect(world.writes).toEqual([]);
    expect(result.reply).toMatch(/Would you like me to confirm it\?$/);
  });

  it.each(["Can you confirm my appointment?", "Will do", "Yes. Is parking a problem?", "That works, right?", "Is it still good? Yes, keep it.", "Does it? Sure"])(
    "%j says more than a question",
    (message) => expect(onlyAsks(message)).toBe(false),
  );
});
