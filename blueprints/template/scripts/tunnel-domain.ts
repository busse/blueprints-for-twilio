// Prints the public host name of the ngrok tunnel that make run-local
// starts. It reads ngrok's local inspection API, which listens on
// 127.0.0.1:4040, and tries for up to 15 seconds while the tunnel starts.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const INSPECTION_URL = "http://127.0.0.1:4040/api/tunnels";

/** The host name of the first https tunnel in ngrok's tunnel list, or "" when there is none. */
export const extractTunnelDomain = (body: unknown): string => {
  const tunnels = typeof body === "object" && body !== null ? (body as { tunnels?: unknown }).tunnels : undefined;
  if (!Array.isArray(tunnels)) return "";
  const publicUrls = tunnels
    .map((tunnel) => (typeof tunnel === "object" && tunnel !== null ? (tunnel as { public_url?: unknown }).public_url : undefined))
    .filter((url): url is string => typeof url === "string" && url.startsWith("https://"));
  return publicUrls[0] === undefined ? "" : new URL(publicUrls[0]).hostname;
};

const findTunnelDomain = async (attempts: number): Promise<string> => {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const domain = extractTunnelDomain(await (await fetch(INSPECTION_URL)).json());
      if (domain !== "") return domain;
    } catch {
      // ngrok isn't listening yet.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1000));
  }
  return "";
};

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  const domain = await findTunnelDomain(15);
  if (domain === "") {
    console.error("Error: no ngrok tunnel was found. Check that ngrok is signed in with ngrok config add-authtoken.");
    process.exitCode = 1;
  } else {
    console.log(domain);
  }
}
