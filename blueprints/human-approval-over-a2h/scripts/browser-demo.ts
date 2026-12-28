// Runs the passkey ceremony in a real browser with no person and no device:
// a headless Chrome that this script launches, with a virtual WebAuthn
// authenticator from the Chrome DevTools Protocol. Leopold Ostrander signs
// in, adds a passkey, and approves the newest waiting proposal with it.
// The page's own script and Chrome's own WebAuthn stack do the ceremony,
// so this exercises the same path a phone would, except the authenticator.
//
//   make browser-demo      (with make dev running and a proposal waiting)
//
// It needs Google Chrome or Chromium. Set CHROME_PATH if it isn't found.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LOCAL, stackOrExit } from "./local";

stackOrExit();

const isAnswering = await fetch(`${LOCAL.appOrigin}/login`).then((response) => response.ok, () => false);
if (!isAnswering) {
  console.error("Error: nothing answered on port 8793. Start make dev in another terminal, then run make browser-demo again.");
  process.exit(1);
}

const CHROME_CANDIDATES = [
  process.env["CHROME_PATH"] ?? "",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

const chromePath = CHROME_CANDIDATES.find((candidate) => candidate !== "" && existsSync(candidate));
if (!chromePath) {
  console.error("Error: Chrome or Chromium was not found. Install one, or set CHROME_PATH to its executable.");
  process.exit(1);
}

const profileDirectory = mkdtempSync(join(tmpdir(), "approval-demo-"));
const chrome = spawn(chromePath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profileDirectory}`, "--no-first-run", "about:blank"], {
  stdio: ["ignore", "ignore", "pipe"],
});

const browserUrl = await new Promise<string>((resolve, reject) => {
  let output = "";
  chrome.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
    if (match?.[1]) resolve(match[1]);
  });
  chrome.on("exit", () => reject(new Error("Chrome exited before it was ready")));
});

type Message = { id?: number; method?: string; sessionId?: string; result?: Record<string, unknown>; error?: { message: string } };
const socket = new WebSocket(browserUrl);
await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
let nextId = 0;
const pending = new Map<number, (message: Message) => void>();
const listeners: ((message: Message) => void)[] = [];
socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data)) as Message;
  if (message.id !== undefined) pending.get(message.id)?.(message);
  else listeners.forEach((listener) => listener(message));
});

const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, (message) => (message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result ?? {})));
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

const { targetId } = (await send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
const { sessionId } = (await send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
const page = (method: string, params: Record<string, unknown> = {}) => send(method, params, sessionId);
await page("Page.enable");
await page("WebAuthn.enable");
const { authenticatorId } = (await page("WebAuthn.addVirtualAuthenticator", {
  options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
})) as { authenticatorId: string };

/** Runs an action that navigates, and waits for the next page to load. */
const andWaitForLoad = async (action: () => Promise<unknown>): Promise<void> => {
  const loaded = new Promise<void>((resolve) => {
    const listener = (message: Message) => {
      if (message.method === "Page.loadEventFired" && message.sessionId === sessionId) {
        listeners.splice(listeners.indexOf(listener), 1);
        resolve();
      }
    };
    listeners.push(listener);
  });
  let timer: NodeJS.Timeout | undefined;
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the page did not load in 15 seconds")), 15_000);
  });
  try {
    await Promise.race([action().then(() => loaded), tooLate]);
  } finally {
    clearTimeout(timer);
  }
};

const evaluate = async (expression: string): Promise<string> => {
  const { result, exceptionDetails } = (await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
    result: { value?: unknown };
    exceptionDetails?: unknown;
  };
  // A missing button means the app refused the step, and its page says why.
  if (exceptionDetails) {
    const shown = (await page("Runtime.evaluate", { expression: "document.body.innerText", returnByValue: true })) as { result: { value?: unknown } };
    throw new Error(`the page didn't have what this step needs. It says:\n${String(shown.result.value ?? "")}`);
  }
  return String(result.value ?? "");
};

const goTo = (path: string) => andWaitForLoad(() => page("Page.navigate", { url: `${LOCAL.appOrigin}${path}` }));
const pageText = () => evaluate("document.querySelector('main').innerText");
const step = (text: string) => console.log(`\n== ${text}`);

try {
  step("Sign in as Leopold Ostrander, a supervisor who didn't file the proposal");
  await goTo("/login");
  const { email, password } = LOCAL.people.leopold;
  await andWaitForLoad(() =>
    evaluate(`document.querySelector('[name=email]').value=${JSON.stringify(email)};document.querySelector('[name=password]').value=${JSON.stringify(password)};document.querySelector('form').submit()`),
  );
  console.log(await evaluate("location.pathname"));

  step("Add a passkey: the page's script calls navigator.credentials.create, and the virtual authenticator answers");
  await goTo("/passkeys");
  await andWaitForLoad(() => evaluate("document.querySelector('form[action=\"/passkeys/register\"]').submit()"));
  await andWaitForLoad(() => evaluate("document.querySelector('[data-passkey-start]').click()"));
  console.log(await pageText());

  step("Open the newest waiting proposal");
  await goTo("/approvals");
  const href = await evaluate("Array.from(document.querySelectorAll('.card')).find((card) => card.innerText.includes('Waiting for a decision'))?.querySelector('a')?.getAttribute('href') ?? ''");
  if (!href) throw new Error("no proposal is waiting. Run make conversation first.");
  await goTo(href);

  step("Approve it: the page's script calls navigator.credentials.get on a single-use challenge");
  await andWaitForLoad(() => evaluate("document.querySelector('form[action$=\"/approve/sign\"]').submit()"));
  console.log(await evaluate("document.querySelector('[data-passkey-status]').innerText"));
  await andWaitForLoad(() => evaluate("document.querySelector('[data-passkey-start]').click()"));
  console.log(await pageText());

  const { credentials } = (await page("WebAuthn.getCredentials", { authenticatorId })) as { credentials: { signCount: number }[] };
  step(`The virtual authenticator holds ${credentials.length} passkey, used ${credentials[0]?.signCount ?? 0} time(s)`);
} catch (error) {
  console.error(`Error: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  socket.close();
  const exited = new Promise((resolve) => chrome.once("exit", resolve));
  chrome.kill();
  await exited;
  rmSync(profileDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
