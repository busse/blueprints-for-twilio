// The few TwiML documents the channel writes itself. Everything that
// connects a call to Conversation Relay is built by the Agent Connect SDK.

const escapeXml = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';

/** Says one short message, then hangs up. Used to refuse a call with no other work. */
export const sayAndHangUp = (message: string): string =>
  `${XML_DECLARATION}<Response><Say>${escapeXml(message)}</Say><Hangup/></Response>`;

/** Hangs up. The answer to the Conversation Relay action callback once a session ends. */
export const hangUp = (): string => `${XML_DECLARATION}<Response><Hangup/></Response>`;

export const twimlResponse = (twiml: string): Response =>
  new Response(twiml, { status: 200, headers: { "content-type": "application/xml", "cache-control": "no-store" } });
