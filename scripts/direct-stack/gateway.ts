// The one address the app talks to. It sends /rest/v1 to PostgREST and
// /auth/v1 to Supabase Auth, as Supabase's own gateway does.
import { createServer, request, type Server } from "node:http";

import { PORTS } from "./settings";

export type Route = { port: number; path: string };

export const routeFor = (url: string): Route | null => {
  const match = /^\/(rest|auth)\/v1(?=[/?]|$)/.exec(url);
  if (!match) return null;
  const rest = url.slice(match[0].length);
  return { port: match[1] === "rest" ? PORTS.rest : PORTS.auth, path: rest.startsWith("/") ? rest : `/${rest}` };
};

export const createGateway = (): Server =>
  createServer((incoming, outgoing) => {
    const route = routeFor(incoming.url ?? "/");
    if (!route) {
      outgoing.writeHead(404).end();
      return;
    }
    const headers = { ...incoming.headers };
    const apiKey = headers["apikey"];
    // A request with only an API key acts as that key's role.
    if (!headers.authorization && typeof apiKey === "string") headers.authorization = `Bearer ${apiKey}`;
    const forwarded = request(
      { host: "127.0.0.1", port: route.port, method: incoming.method, path: route.path, headers },
      (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      },
    );
    forwarded.on("error", () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    outgoing.on("close", () => forwarded.destroy());
    incoming.pipe(forwarded);
  });
