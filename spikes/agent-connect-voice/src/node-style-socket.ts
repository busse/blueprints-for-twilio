// Wraps an accepted Workers WebSocket so it looks like the Node `ws` socket
// the Agent Connect Conversation Relay provider expects.
//
// What the provider uses (twilio-agent-connect 2.7.0, dist/index.js,
// ConversationRelayProvider):
//   - ws.on("message", (data) => ...) and calls data.toString()
//   - ws.on("close", () => ...)
//   - ws.on("error", (error) => ...)
//   - ws.send(string)
//   - ws.readyState compared with WebSocket.OPEN imported from "ws"
//
// The adapter also covers once, off, emit, close, and terminate, which
// TACServer and the other voice providers call, so a wrong guess about the
// provider's surface fails loudly in tests instead of at runtime. Binary
// frames, ping and pong, and the `ws` stream API are not covered.

import { Buffer } from "node:buffer";

export type NodeStyleSocketEvent = "message" | "close" | "error" | "open";

type Listener = (...eventArguments: unknown[]) => void;

export type NodeStyleSocket = {
  readonly readyState: number;
  on: (event: NodeStyleSocketEvent, listener: Listener) => NodeStyleSocket;
  once: (event: NodeStyleSocketEvent, listener: Listener) => NodeStyleSocket;
  off: (event: NodeStyleSocketEvent, listener: Listener) => NodeStyleSocket;
  removeListener: (event: NodeStyleSocketEvent, listener: Listener) => NodeStyleSocket;
  emit: (event: NodeStyleSocketEvent, ...eventArguments: unknown[]) => boolean;
  send: (data: string | ArrayBuffer | Uint8Array) => void;
  close: (code?: number, reason?: string) => void;
  terminate: () => void;
  listenerCount: (event: NodeStyleSocketEvent) => number;
};

export type SocketTraffic = {
  onReceived?: (text: string) => void;
  onSent?: (text: string) => void;
};

const toBuffer = (data: string | ArrayBuffer): Buffer =>
  typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(new Uint8Array(data));

/**
 * Builds the adapter. The caller must already have called `accept()` on the
 * Workers socket. Listeners are attached with addEventListener, so the
 * Durable Object cannot hibernate while the socket is open.
 */
export const createNodeStyleSocket = (
  workersSocket: WebSocket,
  traffic: SocketTraffic = {},
): NodeStyleSocket => {
  const listeners = new Map<NodeStyleSocketEvent, Listener[]>();

  const listFor = (event: NodeStyleSocketEvent): Listener[] => listeners.get(event) ?? [];

  const emit = (event: NodeStyleSocketEvent, ...eventArguments: unknown[]): boolean => {
    const current = [...listFor(event)];
    for (const listener of current) listener(...eventArguments);
    return current.length > 0;
  };

  const socket: NodeStyleSocket = {
    get readyState() {
      return workersSocket.readyState;
    },
    on: (event, listener) => {
      listeners.set(event, [...listFor(event), listener]);
      return socket;
    },
    once: (event, listener) => {
      const wrapped: Listener = (...eventArguments) => {
        socket.off(event, wrapped);
        listener(...eventArguments);
      };
      return socket.on(event, wrapped);
    },
    off: (event, listener) => {
      listeners.set(
        event,
        listFor(event).filter((candidate) => candidate !== listener),
      );
      return socket;
    },
    removeListener: (event, listener) => socket.off(event, listener),
    emit,
    send: (data) => {
      if (typeof data === "string") traffic.onSent?.(data);
      workersSocket.send(data);
    },
    close: (code, reason) => workersSocket.close(code, reason),
    // Workers has no abrupt close. 1001 ("going away") is the closest code a
    // server may send.
    terminate: () => workersSocket.close(1001, "terminated"),
    listenerCount: (event) => listFor(event).length,
  };

  workersSocket.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as string | ArrayBuffer;
    if (typeof data === "string") traffic.onReceived?.(data);
    // `ws` hands listeners a Buffer and an isBinary flag for every frame.
    emit("message", toBuffer(data), typeof data !== "string");
  });
  workersSocket.addEventListener("close", (event: CloseEvent) => {
    emit("close", event.code, Buffer.from(event.reason ?? "", "utf8"));
  });
  workersSocket.addEventListener("error", (event: Event) => {
    const message = "message" in event ? String((event as ErrorEvent).message) : "WebSocket error";
    emit("error", new Error(message));
  });

  return socket;
};
