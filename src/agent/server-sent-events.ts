// Reads a server-sent events body into events, for the model adapters
// that stream. It follows the parts of the format the model providers use:
// `event:` and `data:` fields, events separated by a blank line, comment
// lines starting with a colon, and several `data:` lines joined with a line
// break. Written against ReadableStream and TextDecoder, so it runs in
// Workers and Node.js.

export type ServerSentEvent = { event: string | null; data: string };

/** Parses complete events out of text, and returns the unfinished rest. */
export const parseServerSentEvents = (text: string): { events: ServerSentEvent[]; rest: string } => {
  const normalized = text.replace(/\r\n?/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: ServerSentEvent[] = [];
  for (const block of blocks) {
    let event: string | null = null;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.length === 0 || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    if (event !== null || data.length > 0) events.push({ event, data: data.join("\n") });
  }
  return { events, rest };
};

/** Yields each event of a streamed response body as it arrives. */
export async function* readServerSentEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ServerSentEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseServerSentEvents(buffer);
      buffer = parsed.rest;
      yield* parsed.events;
    }
    buffer += decoder.decode();
    // A last event without the closing blank line still counts.
    if (buffer.trim().length > 0) yield* parseServerSentEvents(`${buffer}\n\n`).events;
  } finally {
    reader.releaseLock();
  }
}
