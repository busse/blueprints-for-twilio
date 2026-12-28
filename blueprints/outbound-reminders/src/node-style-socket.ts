// Gives an accepted Workers WebSocket the part of the Node `ws` socket
// interface the Agent Connect Conversation Relay provider calls: on("message"),
// on("close"), on("error"), send(string), close, and readyState. Without it,
// handleWebSocketConnection fails at once with "ws.on is not a function".
// Binary sends, ping and pong, and the ws stream API aren't covered.

import { Buffer } from "node:buffer";

type SocketEvent = "message" | "close" | "error" | "open";
type Listener = (...eventArguments: unknown[]) => void;

export type NodeStyleSocket = {
  readonly readyState: number;
  on: (event: SocketEvent, listener: Listener) => NodeStyleSocket;
  once: (event: SocketEvent, listener: Listener) => NodeStyleSocket;
  off: (event: SocketEvent, listener: Listener) => NodeStyleSocket;
  removeListener: (event: SocketEvent, listener: Listener) => NodeStyleSocket;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  terminate: () => void;
};

/** Wraps a socket the caller has already accept()ed. `onFrame` sees each text frame before the SDK does. */
export const createNodeStyleSocket = (workersSocket: WebSocket, onFrame: (text: string) => void, onClosed: () => void): NodeStyleSocket => {
  const listeners = new Map<SocketEvent, Listener[]>();
  const emit = (event: SocketEvent, ...eventArguments: unknown[]): void => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(...eventArguments);
  };
  const socket: NodeStyleSocket = {
    get readyState() {
      return workersSocket.readyState;
    },
    on: (event, listener) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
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
      listeners.set(event, (listeners.get(event) ?? []).filter((candidate) => candidate !== listener));
      return socket;
    },
    removeListener: (event, listener) => socket.off(event, listener),
    send: (data) => workersSocket.send(data),
    close: (code, reason) => workersSocket.close(code, reason),
    // Workers has no abrupt close. 1001 is the closest code a server may send.
    terminate: () => workersSocket.close(1001, "terminated"),
  };

  let closed = false;
  workersSocket.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as string | ArrayBuffer;
    if (typeof data === "string") onFrame(data);
    // ws hands listeners a Buffer and an isBinary flag for every frame.
    emit("message", typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(new Uint8Array(data)), typeof data !== "string");
  });
  workersSocket.addEventListener("close", (event: CloseEvent) => {
    if (closed) return;
    closed = true;
    emit("close", event.code, Buffer.from(event.reason ?? "", "utf8"));
    onClosed();
  });
  workersSocket.addEventListener("error", () => {
    // workerd fires an error event right after a clean close from the client.
    // It carries no news then, so the SDK doesn't log it as a channel error.
    if (!closed) emit("error", new Error("WebSocket error"));
  });
  return socket;
};
