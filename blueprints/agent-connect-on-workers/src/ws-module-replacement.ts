// Stands in for the `ws` package in the Worker bundle (see the alias in
// wrangler.toml). The bundler would otherwise pick ws/browser.js, which
// leaves the SDK's `import { WebSocket } from "ws"` undefined, and the
// Conversation Relay provider's `ws.readyState === WebSocket.OPEN` check
// throws a TypeError on the first spoken reply. The provider reads only the
// ready-state constants, so that's all this module exports.

export const WebSocket = Object.freeze({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
