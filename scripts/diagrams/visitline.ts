// The diagrams for Visitline, the working demo: the whole system, the life of
// a call, the life of a reminder, what one turn decides in code and what it
// asks the model, and where a call's dollar went on the real bill.

import { layoutSequence } from "./sequence";
import { arrow, legend, node, nodeShape, note, region, step, svgDocument, text, textLines } from "./svg";

const firmCard = (x: number, y: number, width: number, height: number, label: string): string =>
  [
    `<rect class="boundary" x="${x + 6}" y="${y - 6}" width="${width}" height="${height}" rx="8"/>`,
    `<rect class="boundary" x="${x + 3}" y="${y - 3}" width="${width}" height="${height}" rx="8"/>`,
    `<rect class="boundary" x="${x}" y="${y}" width="${width}" height="${height}" rx="8"/>`,
    text(x + 10, y + 18, label, { className: "s t boundary-text" }),
  ].join("\n  ");

/** The whole working demo on one page, with each firm's slice drawn as a boundary. */
export const systemDiagram = (): string =>
  svgDocument({
    id: "system",
    width: 968,
    height: 810,
    title: "Visitline, the whole working demo",
    description:
      "A policyholder calls a firm's Twilio phone number. Each firm has its own phone number, Conversation Configuration, and Twilio Conversation Memory store, drawn inside a firm boundary. " +
      "Twilio sends the voice webhook to the Worker on Cloudflare Workers, which checks the signature and routes the call to one firm by the number that was called. " +
      "Twilio Conversation Relay carries the call's words as text over a WebSocket to a Durable Object, one per call, which creates the call's conversation in Twilio Conversation Orchestrator. " +
      "Each turn asks the model for a reply and reads and writes Supabase as the firm's agent account, where row-level security keeps each of the four firms' rows apart. " +
      "After the conversation ends, Twilio Conversation Intelligence sends its results to the Worker. The Worker's scheduled jobs ask Twilio to place reminder calls. " +
      "Firm staff sign in to the firm console, which reads and writes Supabase as the signed-in person. " +
      "Text messages would arrive through Conversation Orchestrator. That path is built and tested against fakes, and switched off.",
    body: [
      region({ x: 196, y: 16, width: 222, height: 430, label: "Twilio" }),
      region({ x: 570, y: 16, width: 224, height: 500, label: "Cloudflare Workers" }),
      region({ x: 570, y: 564, width: 382, height: 172, label: "Supabase" }),

      node({ kind: "person", x: 16, y: 63, width: 136, height: 58, title: "Policyholder", lines: ["calls the firm"] }),
      node({ kind: "person", x: 16, y: 453, width: 136, height: 58, title: "Firm staff", lines: ["by role"] }),

      firmCard(208, 50, 196, 180, "Each firm has its own"),
      node({ kind: "twilio", x: 220, y: 74, width: 172, height: 36, title: "Phone number" }),
      node({ kind: "twilio", x: 220, y: 118, width: 172, height: 48, title: ["Conversation", "Configuration"] }),
      node({ kind: "twilio", x: 220, y: 174, width: 172, height: 48, title: ["Conversation", "Memory store"] }),

      node({ kind: "twilio", x: 208, y: 244, width: 196, height: 50, title: ["Twilio Conversation", "Intelligence"] }),
      node({ kind: "twilio", x: 208, y: 314, width: 196, height: 50, title: ["Twilio Conversation", "Orchestrator"] }),
      node({ kind: "twilio", x: 208, y: 382, width: 196, height: 50, title: ["Twilio Conversation", "Relay"] }),

      node({ kind: "code", x: 582, y: 46, width: 200, height: 306, title: "Worker", lines: ["checks each signature,", "routes to one firm by", "the called number,", "runs the scheduled jobs"] }),
      node({ kind: "code", x: 582, y: 382, width: 200, height: 50, title: "Durable Object", lines: ["one per call"] }),
      node({ kind: "code", x: 582, y: 450, width: 200, height: 50, title: "Firm console", lines: ["staff pages"] }),

      node({ kind: "external", x: 824, y: 368, width: 128, height: 78, title: "Model", lines: ["when a turn", "needs one"] }),

      node({ kind: "database", x: 584, y: 592, width: 354, height: 130, title: "", lines: [] }),
      text(761, 624, "Postgres with row-level security", { anchor: "middle", className: "s t ink" }),
      ...[["Harbor", "Ridge"], ["Blue", "Heron"], ["Quillfen", "Mutual"], ["Corro-", "wind"]].flatMap(([first = "", second = ""], index) => [
        `<rect class="boundary" x="${596 + index * 85}" y="${638}" width="77" height="70" rx="8"/>`,
        textLines(634.5 + index * 85, 666, [first, second], { anchor: "middle", className: "s ink" }),
      ]),

      // Every label between two regions sits in the gap between them, clear of
      // both dashed borders. The gap is wide enough for the longest label.
      arrow({ points: [[152, 92], [218, 92]], label: "Call", labelAt: [174, 83] }),
      arrow({ points: [[84, 117], [84, 344], [206, 344]], style: "off", label: ["Texts", "(off)"], labelAt: [118, 246] }),

      arrow({ points: [[392, 84], [580, 84]], label: "Voice webhook", labelAt: [494, 76] }),
      arrow({ points: [[582, 102], [394, 102]], label: ["Places reminder", "calls"], labelAt: [494, 122] }),
      arrow({ points: [[404, 284], [580, 284]], label: ["Results after", "the end"], labelAt: [494, 258] }),
      arrow({ points: [[404, 330], [580, 330]], style: "off", label: "Texts (off)", labelAt: [494, 322] }),
      arrow({ points: [[582, 392], [548, 392], [548, 352], [406, 352]] }),
      text(494, 375, "Creates", { anchor: "middle", className: "s ink", halo: true }),
      arrow({ points: [[404, 418], [580, 418]], both: true, label: ["Words as text,", "a WebSocket"], labelAt: [494, 446] }),
      arrow({ points: [[306, 314], [306, 296]] }),
      text(314, 309, "at the end", { className: "small muted", halo: true }),

      arrow({ points: [[782, 407], [822, 407]], both: true }),
      arrow({ points: [[782, 424], [806, 424], [806, 590]] }),
      textLines(814, 478, ["As the firm's", "agent account"], { className: "s ink", halo: true }),
      arrow({ points: [[152, 482], [580, 482]], label: "Signs in", labelAt: [360, 473] }),
      arrow({ points: [[682, 500], [682, 590]] }),
      text(690, 545, "As the person", { className: "s ink", halo: true }),

      step(1, 174, 114),
      step(2, 494, 52),
      step(3, 440, 400),
      step(4, 802, 386),
      step(5, 828, 512),
      step(6, 440, 298),

      legend(16, 766, ["person", "twilio", "code", "database", "external", "tenant", "off"], { off: "Built, switched off" }, 936),
    ],
  });

const TWILIO_RELAY = { kind: "twilio", title: ["Twilio", "Conversation", "Relay"] } as const;
const TWILIO_ORCHESTRATOR = { kind: "twilio", title: ["Twilio", "Conversation", "Orchestrator"] } as const;
const TWILIO_INTELLIGENCE = { kind: "twilio", title: ["Twilio", "Conversation", "Intelligence"] } as const;

/** One incoming call from the first ring to the results after it ends, with the timings that matter. */
export const lifeOfACallDiagram = (): string => {
  const layout = layoutSequence({
    width: 880,
    timeColumn: 78,
    headerHeight: 74,
    participants: [
      { id: "caller", kind: "person", title: "Caller" },
      { id: "relay", ...TWILIO_RELAY },
      { id: "call", kind: "code", title: ["Worker and", "Durable", "Object"] },
      { id: "database", kind: "database", title: "Supabase", lines: ["as the agent"] },
      { id: "orchestrator", ...TWILIO_ORCHESTRATOR },
      { id: "intelligence", ...TWILIO_INTELLIGENCE },
    ],
    steps: [
      { type: "section", label: "The call is answered" },
      { type: "message", from: "caller", to: "relay", label: "Calls the firm's number", time: "0 s" },
      { type: "message", from: "relay", to: "call", label: "Voice webhook, routed by the number" },
      { type: "message", from: "call", to: "database", label: "Signs in as the firm's agent" },
      { type: "message", from: "call", to: "orchestrator", label: "Creates the conversation" },
      { type: "message", from: "call", to: "relay", label: "Greeting and socket address" },
      { type: "message", from: "relay", to: "caller", label: ["Greeting names the firm.", "Nothing can interrupt it."], time: "about 10 s" },
      { type: "section", label: "Each turn" },
      { type: "message", from: "relay", to: "call", label: "The caller's words, as text", time: "turn starts" },
      { type: "self", at: "call", label: ["Waits for more words"], time: "+0.6 s" },
      { type: "note", from: "call", to: "database", lines: ["Code decides first. The model is asked", "only when code can't settle the turn."] },
      { type: "message", from: "call", to: "relay", label: "“I'm still working on that.”", time: "+2.5 s" },
      { type: "message", from: "call", to: "database", label: "One write at most" },
      { type: "message", from: "call", to: "relay", label: "Reply, a sentence at a time" },
      { type: "message", from: "relay", to: "caller", label: "Spoken reply" },
      { type: "note", from: "caller", to: "call", tone: "warn", lines: ["At 12 s the turn stops: a person will", "call back, and the call stays open."], time: "+12 s" },
      { type: "note", from: "caller", to: "call", tone: "warn", lines: ["20 s of silence after a reply:", "“Are you still there?”"], time: "quiet 20 s" },
      { type: "section", label: "The call ends" },
      { type: "message", from: "caller", to: "relay", label: "Hangs up, or the call is ended", time: "10 min cap" },
      { type: "message", from: "call", to: "database", label: "Saves state, one priced receipt" },
      { type: "message", from: "orchestrator", to: "intelligence", label: ["Closes when the", "call ends"] },
      { type: "message", from: "intelligence", to: "call", label: "Summary and operator results", time: "seconds later" },
      { type: "message", from: "call", to: "database", label: "Stored for the firm" },
    ],
    legend: ["person", "twilio", "code", "database"],
  });
  return svgDocument({
    id: "life-of-a-call",
    width: 880,
    height: layout.height,
    title: "The life of a call",
    description:
      "A sequence with six participants: the caller, Twilio Conversation Relay, the Worker and the call's Durable Object, Supabase as the firm's agent account, Twilio Conversation Orchestrator, and Twilio Conversation Intelligence. " +
      "At 0 seconds the caller calls the firm's number. The Worker routes the voice webhook by the called number to the call's Durable Object. It signs in as the firm's agent, creates the conversation, and returns the greeting and the socket address. The greeting names the firm, nothing can interrupt it, and it takes about 10 seconds. " +
      "In each turn the caller's words arrive as text. The call waits 0.6 seconds for more words. Code decides first, and the model is asked only when code can't settle the turn. If nothing has been said by 2.5 seconds, the call says it's still working on it. The turn makes one write at most, and the reply is sent a sentence at a time and spoken. At 12 seconds a turn stops, a person will call back, and the call stays open. After 20 seconds of silence following a reply, the assistant asks whether the caller is still there. " +
      "The call ends when the caller hangs up or the call is ended, at 10 minutes at most. The Durable Object saves the state and records one priced receipt. Conversation Orchestrator closes the conversation when the call ends, and seconds later Conversation Intelligence sends the summary and operator results to the Worker, which stores them for the firm.",
    body: layout.body,
  });
};

/** One reminder call, from the release in the database to the visit question, with the opening fixed after the first real call. */
export const lifeOfAReminderDiagram = (): string => {
  const layout = layoutSequence({
    width: 880,
    timeColumn: 86,
    headerHeight: 74,
    participants: [
      { id: "policyholder", kind: "person", title: "Policyholder" },
      { id: "relay", ...TWILIO_RELAY },
      { id: "voice", kind: "twilio", title: ["Twilio", "Programmable", "Voice"] },
      { id: "call", kind: "code", title: ["Worker and", "Durable", "Object"] },
      { id: "database", kind: "database", title: "Supabase" },
      { id: "job", kind: "code", title: ["Reminders", "job"], lines: ["on the cron"] },
    ],
    steps: [
      { type: "section", label: "The database decides who may be called" },
      { type: "message", from: "job", to: "database", label: "Release due reminders", time: "each minute" },
      { type: "note", from: "call", to: "job", lines: ["Consent, opt-outs, 8:00am to 8:50pm local,", "quiet hours, and once each, all checked here"] },
      { type: "message", from: "database", to: "job", label: "Reminders that may go now" },
      { type: "message", from: "job", to: "voice", label: "Place a call from the firm's number" },
      { type: "message", from: "voice", to: "policyholder", label: "Rings" },
      { type: "section", label: "Who answered" },
      { type: "message", from: "voice", to: "call", label: "Answered by a person or a machine", time: "on answer" },
      { type: "message", from: "call", to: "database", label: "This reminder, this call?" },
      { type: "message", from: "database", to: "call", label: "A name and a number, no visit" },
      { type: "message", from: "call", to: "relay", label: "The opening, as the greeting" },
      { type: "message", from: "relay", to: "policyholder", label: ["“…calling for Avery Lindqvist about an", "inspection. Is this Avery Lindqvist?”"] },
      {
        type: "note",
        from: "policyholder",
        to: "call",
        tone: "warn",
        lines: ["Fixed after the first real reminder call:", "one breath, can't be interrupted, and a", "“Hello?” while it plays is dropped.", "No person has tested the fixes yet."],
      },
      { type: "message", from: "policyholder", to: "relay", label: "“Yes, this is Avery.”" },
      { type: "self", at: "call", label: ["Identity check in code,", "no model"] },
      { type: "section", label: "Only now is the visit read" },
      { type: "message", from: "call", to: "database", label: "Record answered, then read the visit" },
      { type: "message", from: "relay", to: "policyholder", label: ["The visit. “Does that time", "still work for you?”"] },
      { type: "message", from: "policyholder", to: "relay", label: "“Yes.” Confirmed in code" },
      { type: "message", from: "call", to: "database", label: "Outcome and one receipt" },
    ],
    legend: ["person", "twilio", "code", "database"],
  });
  return svgDocument({
    id: "life-of-a-reminder",
    width: 880,
    height: layout.height,
    title: "The life of a reminder call",
    description:
      "A sequence with six participants: the policyholder, Twilio Conversation Relay, Twilio Programmable Voice, the Worker and the call's Durable Object, Supabase, and the reminders job on the Worker's cron. " +
      "Each minute the job asks Supabase to release due reminders. The database checks consent, opt-outs, the fixed contact hours of 8:00am to 8:50pm local time, the firm's quiet hours, and that each goes once, and returns only the reminders that may go now. The job asks Twilio to place a call from the firm's number, and the phone rings. " +
      "When it's answered, Twilio tells the Worker whether a person or a machine answered. The Durable Object asks the database whether this reminder is being placed on this call, and gets a name and a number and no visit. The opening, sent as the greeting, asks for the policyholder by name. " +
      "The opening was fixed after the first real reminder call: it's one breath, it can't be interrupted, and a hello while it plays is dropped. No person has tested the fixes yet. " +
      "The policyholder says yes, and the identity check runs in code with no model. Only then does the call record the answer and read the visit. It asks whether the time still works, a plain yes is confirmed in code, and the call records the outcome and one receipt.",
    body: layout.body,
  });
};

/** What one turn decides in code, and the only two places it asks a model. */
export const turnCodeAndModelDiagram = (): string => {
  const codeX = 16;
  const codeWidth = 450;
  const modelX = 520;
  const modelWidth = 184;
  const rows: { y: number; height: number; title: string; lines: string[] }[] = [
    { y: 126, height: 70, title: "Find the policyholder and the visit", lines: ["from the sender's number, in the routed firm only.", "An unknown number goes to a person."] },
    { y: 212, height: 88, title: "Screen the message", lines: ["Coverage, claim value, liability, or payment goes", "to a person. An injection signal means this turn", "writes nothing."] },
    { y: 316, height: 88, title: "Settle it in code when the words allow", lines: ["A greeting, a choice of an offered time, a plain yes,", "a move to a named day, a weekend request, or", "“nothing else” needs no model."] },
    { y: 420, height: 70, title: "Otherwise, ask the model", lines: ["with five tools, at most 4 calls and 12,000 tokens", "a turn, and 8 seconds a call"] },
    { y: 506, height: 88, title: "Check every tool call", lines: ["One write a turn, on the policyholder's own visit.", "No tool takes an id. A move outside policy", "can only become a proposal."] },
    { y: 610, height: 70, title: "Build the reply", lines: ["Actions are told from templates. Model words are", "used only for a clarifying question, after checks."] },
  ];
  const body: string[] = [
    region({ x: 8, y: 92, width: codeWidth + 16, height: 604, label: "Decided in code" }),
    region({ x: modelX - 8, y: 92, width: modelWidth + 16, height: 604, label: "Asked of a model", labelAnchor: "end" }),
    node({ kind: "person", x: codeX + 100, y: 16, width: 250, height: 52, title: "A policyholder's message" }),
    arrow({ points: [[codeX + 225, 68], [codeX + 225, 124]] }),
  ];
  rows.forEach((row, index) => {
    body.push(node({ kind: "code", x: codeX, y: row.y, width: codeWidth, height: row.height, title: row.title, lines: row.lines }));
    body.push(step(index + 1, codeX + 2, row.y + 2));
    const next = rows[index + 1];
    if (next !== undefined) body.push(arrow({ points: [[codeX + 225, row.y + row.height], [codeX + 225, next.y - 2]] }));
  });
  body.push(
    node({ kind: "external", x: modelX, y: 218, width: modelWidth, height: 88, title: "Topic classifier", lines: ["yes or no, asked when", "a word is outside the", "fixed scheduling words"] }),
    arrow({ points: [[codeX + codeWidth, 262], [modelX - 2, 262]], both: true }),
    node({ kind: "external", x: modelX, y: 420, width: modelWidth, height: 70, title: "Main model call", lines: ["picks a tool, or", "asks a question"] }),
    arrow({ points: [[codeX + codeWidth, 455], [modelX - 2, 455]], both: true }),
    node({ kind: "database", x: codeX + 125, y: 708, width: 200, height: 62, title: "Supabase", lines: ["checks policy again"] }),
    arrow({ points: [[codeX + 225, 680], [codeX + 225, 706]] }),
    note(modelX, 530, modelWidth, ["A model can't skip a", "step on the left, and", "its arguments name", "no row."]),
    legend(16, 798, ["person", "code", "external", "database"], { external: "Model" }),
  );
  return svgDocument({
    id: "turn-code-and-model",
    width: 720,
    height: 814,
    title: "What one turn decides in code and what it asks a model",
    description:
      "A policyholder's message goes through six steps decided in code. 1, find the policyholder and the visit from the sender's number in the routed firm only, and send an unknown number to a person. " +
      "2, screen the message: coverage, claim value, liability, or payment goes to a person, and an injection signal means the turn writes nothing. When a word is outside the fixed scheduling words, a topic classifier model answers yes or no. " +
      "3, settle the turn in code when the words allow: a greeting, a choice of an offered time, a plain yes, a move to a named day, a weekend request, or nothing else needs no model. " +
      "4, otherwise ask the main model, with five tools, at most 4 calls and 12,000 tokens a turn, and 8 seconds a call. It picks a tool or asks a question. " +
      "5, check every tool call: one write a turn, on the policyholder's own visit, no tool takes an id, and a move outside policy can only become a proposal. " +
      "6, build the reply: actions are told from templates, and the model's words are used only for a clarifying question, after checks. Supabase checks the firm's policy again on every write. A model can't skip a step, and its arguments name no row.",
    body,
  });
};

/** Small labels, each naming the blueprint a part of the demo comes from, wrapped to a width. */
const blueprintChips = (x: number, y: number, maxWidth: number, labels: readonly string[]): string => {
  let cursor = x;
  let row = y;
  const parts: string[] = [];
  for (const label of labels) {
    const width = label.length * 6.5 + 20;
    if (cursor > x && cursor + width > x + maxWidth) {
      cursor = x;
      row += 28;
    }
    parts.push(`<rect class="note" x="${cursor.toFixed(1)}" y="${row}" width="${width.toFixed(1)}" height="22" rx="11"/>`);
    parts.push(text(cursor + width / 2, row + 15.5, label, { anchor: "middle", className: "small t accent" }));
    cursor += width + 8;
  }
  return parts.join("\n  ");
};

/** The working demo's parts, top to bottom, each tagged with the blueprint it comes from. */
export const howTheyFitTogetherDiagram = (): string => {
  const x = 196;
  const width = 508;
  const rows = [
    { y: 16, height: 118, kind: "twilio", title: "Twilio", lines: ["Twilio Conversation Relay, Twilio Conversation", "Orchestrator, Twilio Conversation Memory,", "and Twilio Conversation Intelligence"], chips: ["Multi-tenant: one memory store per firm"] },
    { y: 176, height: 124, kind: "code", title: "Worker on Cloudflare Workers", lines: ["voice and text channels, one Durable Object per call"], chips: ["Agent Connect on Cloudflare Workers", "Multi-tenant: routing by firm", "Supervision loop: the results webhook"] },
    { y: 342, height: 82, kind: "code", title: "Conversation core", lines: ["one turn at a time, as the firm's agent account"], chips: ["Outbound reminders: open slots and rebooking"] },
    { y: 466, height: 150, kind: "database", title: "Supabase", lines: ["each firm's rows behind row-level security"], chips: ["Multi-tenant: row-level security", "Human approval: proposals and passkeys", "Supervision loop: flags and guidance", "Per-conversation receipts"] },
  ] as const;
  const body: string[] = [];
  rows.forEach((row, index) => {
    body.push(nodeShapeBlock(row.kind, x, row.y, width, row.height));
    body.push(text(x + 16, row.y + (row.kind === "database" ? 34 : 26), row.title, { className: "t ink" }));
    body.push(textLines(x + 16, row.y + (row.kind === "database" ? 54 : 46), row.lines, { className: "s muted" }));
    const chipTop = row.y + (row.kind === "database" ? 60 : 52) + (row.lines.length - 1) * 18;
    body.push(blueprintChips(x + 16, chipTop, width - 32, row.chips));
    const next = rows[index + 1];
    if (next !== undefined) body.push(arrow({ points: [[x + width / 2, row.y + row.height + 2], [x + width / 2, next.y - 2]], both: true }));
  });
  body.push(
    node({ kind: "person", x: 16, y: 48, width: 150, height: 56, title: "Policyholder" }),
    arrow({ points: [[166, 76], [194, 76]], both: true }),
    node({ kind: "person", x: 16, y: 512, width: 150, height: 56, title: "Firm staff" }),
    arrow({ points: [[166, 540], [194, 540]], both: true }),
    textLines(16, 594, ["approve, rule on flags,", "read costs"], { className: "small muted" }),
    legend(16, 648, ["person", "twilio", "code", "database"]),
  );
  return svgDocument({
    id: "how-they-fit-together",
    width: 720,
    height: 666,
    title: "How the six blueprints fit together in the working demo",
    description:
      "Four layers from top to bottom, each tagged with the blueprints it comes from. A policyholder calls or texts. Twilio, meaning Twilio Conversation Relay, Twilio Conversation Orchestrator, Twilio Conversation Memory, and Twilio Conversation Intelligence, carries it, with one memory store per firm from the multi-tenant blueprint. " +
      "The Worker on Cloudflare Workers holds the voice and text channels and one Durable Object per call, from the Agent Connect on Cloudflare Workers blueprint, routes by firm from the multi-tenant blueprint, and takes the results webhook from the supervision loop blueprint. " +
      "The conversation core runs one turn at a time as the firm's agent account, with open slots and rebooking from the outbound reminders blueprint. " +
      "Supabase keeps each firm's rows behind row-level security, from the multi-tenant blueprint, and holds proposals and passkeys from the human approval blueprint, flags and guidance from the supervision loop blueprint, and receipts from the per-conversation receipts blueprint. Firm staff approve proposals, rule on flags, and read costs there.",
    body,
  });
};

const nodeShapeBlock = (kind: "twilio" | "code" | "database", x: number, y: number, width: number, height: number): string =>
  nodeShape(kind, x, y, width, height);
