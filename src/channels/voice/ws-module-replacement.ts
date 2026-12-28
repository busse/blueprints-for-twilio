// Stands in for the `ws` package in the Worker bundle (see the alias in
// wrangler.toml). The bundler would otherwise pick `ws/browser.js`, which
// exports a single throwing function, so the Agent Connect SDK's
// `import { WebSocket } from "ws"` would be undefined and every
// `ws.readyState === WebSocket.OPEN` check in the Conversation Relay
// provider would throw a TypeError on the first reply.
//
// The Conversation Relay provider only reads the ready-state constants, so
// this module exports those and nothing that opens a socket. The Media
// Streams providers (which construct client sockets) and @fastify/websocket
// (which constructs a server) are bundled but never run in this Worker.
// Carried over from spikes/agent-connect-voice/.

export const WebSocket = Object.freeze({
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
});
