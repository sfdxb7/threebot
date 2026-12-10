import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// Settings → AI providers: Claude and Codex sign in through the CLI login route; Grok Build (Cursor) and
// Antigravity sign in through T3 Code's own provider.auth route, then the page refreshes the providers.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://ai-providers.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLInputElement", "Event", "ResizeObserver", "IntersectionObserver", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// The CLI login follows its session over server-sent events; the test only needs it to exist.
const eventSources: FakeEventSource[] = [];
class FakeEventSource {
  listeners = new Map<string, Array<(event: { data: string }) => void>>();
  onerror: (() => void) | null = null;
  constructor() { eventSources.push(this); }
  addEventListener(name: string, listener: (event: { data: string }) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }
  close() {}
  emit(name: string, data: unknown) { for (const listener of this.listeners.get(name) ?? []) listener({ data: JSON.stringify(data) }); }
}
globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;

// Mocked sign-in tabs: `popupBlocked` makes window.open return null, as a popup blocker does.
type FakeTab = { opener: unknown; closed: boolean; location: { href: string }; document: { body: { textContent: string } }; close: () => void };
const openedTabs: Array<{ url: string; target: string; tab: FakeTab }> = [];
let popupBlocked = false;
let failT3Start = false;
window.open = ((url: string, target: string) => {
  if (popupBlocked) return null;
  const tab: FakeTab = { opener: window, closed: false, location: { href: url }, document: { body: { textContent: "" } }, close() { tab.closed = true; } };
  openedTabs.push({ url, target, tab });
  return tab as unknown as Window;
}) as unknown as typeof window.open;

type Row = { id: string; label: string; status: string; enabled: boolean; authenticated: boolean };
let rows: Row[] = [];
const calls: Array<{ path: string; body: unknown }> = [];
const session = (status: string, step: unknown) => ({ id: "auth-1", provider: "antigravity", status, step, error: null, updatedAt: 1 });
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  calls.push({ path, body });
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  if (path === "/api/providers/status") return json({ providers: rows });
  if (path === "/api/providers/refresh") {
    rows = rows.filter((row) => row.id !== "antigravity").concat({ id: "antigravity", label: "Antigravity", status: "ready", enabled: true, authenticated: true });
    return json({ refreshed: true });
  }
  if (path === "/api/t3/features") return json({ features: { providerAuth: "supported" } });
  if (path === "/api/t3/providers/auth/start" && failT3Start) return json({ error: "T3 Code didn't answer" }, 502);
  if (path === "/api/t3/providers/auth/start") {
    return json({ supported: true, session: session("waiting", { kind: "oauth", authorizationUrl: "https://accounts.google.com/o/oauth2/auth?state=REDACTED", pasteCallback: true }) });
  }
  if (path === "/api/t3/providers/auth/auth-1") return json({ session: session("waiting", { kind: "oauth", authorizationUrl: "https://accounts.google.com/o/oauth2/auth?state=REDACTED", pasteCallback: true }) });
  if (path === "/api/t3/providers/auth/auth-1/complete") return json({ session: session("signed-in", { kind: "done", account: null }) });
  if (path === "/api/providers/cli-auth/start") {
    return json({ session: { id: "00000000-0000-0000-0000-000000000001", provider: body.provider, status: "starting", verificationUrl: null, userCode: null, error: null, updatedAt: 1 } });
  }
  return json({}, 404);
};

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "ai-providers-test",
    resolveId: (id) => id.endsWith("virtual:ai-providers") ? "\0ai-providers" : undefined,
    load: (id) => id === "\0ai-providers" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { AiProvidersPane } from ${JSON.stringify(join(src, "components/AiProvidersPane.tsx"))};
      export { resetT3Features } from ${JSON.stringify(join(src, "lib/t3Extensions.ts"))};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:ai-providers", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "ai-providers-test-"));
const file = join(directory, "ai-providers.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, AiProvidersPane, resetT3Features } = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const button = (label: string | RegExp) => {
  const found = [...document.querySelectorAll("button, a")].find((candidate) => typeof label === "string" ? candidate.textContent?.trim() === label || candidate.getAttribute("aria-label") === label : label.test(candidate.textContent ?? ""));
  assert.ok(found, `a control "${label}"`);
  return found as HTMLElement;
};
const click = (target: Element) => act(async () => { (target as HTMLElement).click(); await flush(); });
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await flush();
});
async function mount() {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root.render(h(AiProvidersPane)); await flush(); });
  return root;
}

beforeEach(() => {
  calls.length = 0;
  resetT3Features();
  document.body.innerHTML = "";
  openedTabs.length = 0;
  eventSources.length = 0;
  popupBlocked = false;
  rows = [
    { id: "codex", label: "Codex", status: "unauthenticated", enabled: true, authenticated: false },
    { id: "claudeAgent", label: "Claude", status: "ready", enabled: true, authenticated: true },
  ];
});

test("Grok Build and Antigravity get a row even when T3 doesn't list them, and Codex keeps the CLI login", async () => {
  await mount();
  assert.ok(document.querySelector('[data-provider="cursor"]'), "a Grok Build (Cursor) row");
  assert.ok(document.querySelector('[data-provider="antigravity"]'), "an Antigravity row");
  assert.match(document.body.textContent ?? "", /Grok Build \(Cursor\)/);

  await click(button("Connect"));
  assert.deepEqual(calls.at(-1), { path: "/api/providers/cli-auth/start", body: { provider: "codex" } });
});

test("Antigravity connects through T3's sign-in: link, pasted code, then the providers refresh", async () => {
  await mount();
  const row = () => document.querySelector('[data-provider="antigravity"]') as HTMLElement;
  await click(row().querySelector('[aria-label="Connect Antigravity"]')!);
  assert.deepEqual(calls.find((call) => call.path === "/api/t3/providers/auth/start"), { path: "/api/t3/providers/auth/start", body: { provider: "antigravity" } });
  assert.equal((row().querySelector("a[href^='https://accounts.google.com/']") as HTMLAnchorElement | null)?.textContent?.includes("Open the sign-in page"), true);

  await type(row().querySelector("input") as HTMLInputElement, "http://localhost:1/?code=REDACTED");
  await click(button("Finish"));
  assert.deepEqual(calls.find((call) => call.path === "/api/t3/providers/auth/auth-1/complete")?.body, { callbackUrl: "http://localhost:1/?code=REDACTED" });

  const after = calls.slice(calls.findIndex((call) => call.path === "/api/t3/providers/auth/auth-1/complete"));
  assert.ok(after.some((call) => call.path === "/api/providers/refresh"), "T3 is asked to refresh its providers");
  assert.ok(after.some((call) => call.path === "/api/providers/status"), "the list is read again");
  assert.ok(!document.querySelector('[data-provider="antigravity"]'), "the signed-in provider is a plain row, not a connect card");
  assert.match(document.body.textContent ?? "", /Antigravity[\s\S]*Signed in/);
});

const cliSession = (patch: Record<string, unknown>) => ({
  id: "00000000-0000-0000-0000-000000000001", provider: "codex", status: "waiting", verificationUrl: null, userCode: null, error: null, updatedAt: 1, ...patch,
});

test("Codex: Connect opens a blank tab in the click, then points it at the sign-in URL and shows the code", async () => {
  await mount();
  await click(button("Connect"));
  assert.equal(openedTabs.length, 1, "a tab is opened synchronously from the click");
  assert.deepEqual([openedTabs[0].url, openedTabs[0].target], ["", "_blank"]);
  assert.equal(openedTabs[0].tab.opener, null, "opener is cleared instead of using noopener");
  assert.equal(openedTabs[0].tab.document.body.textContent, "Opening sign-in…");
  assert.equal(openedTabs[0].tab.location.href, "", "not navigated before the URL arrives");

  await act(async () => {
    eventSources[0].emit("session", cliSession({ verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-12345" }));
    await flush();
  });
  assert.equal(openedTabs[0].tab.location.href, "https://auth.openai.com/codex/device");
  assert.match(document.body.textContent ?? "", /Finish signing in in the new tab\. Enter this code: ABCD-12345/);
  assert.ok(document.querySelector('a[href="https://auth.openai.com/codex/device"]'), "the link stays as a backup");
});

test("Codex: a blocked popup leaves the visible link as the way in", async () => {
  popupBlocked = true;
  await mount();
  await click(button("Connect"));
  await act(async () => {
    eventSources[0].emit("session", cliSession({ verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-12345" }));
    await flush();
  });
  assert.equal(openedTabs.length, 0);
  assert.ok(document.querySelector('a[href="https://auth.openai.com/codex/device"]'), "the link is shown");
  assert.doesNotMatch(document.body.textContent ?? "", /Finish signing in in the new tab/);
});

test("Antigravity: Connect opens a tab, points it at T3's sign-in URL, and focuses the paste box", async () => {
  await mount();
  const row = () => document.querySelector('[data-provider="antigravity"]') as HTMLElement;
  await click(row().querySelector('[aria-label="Connect Antigravity"]')!);
  assert.equal(openedTabs.length, 1);
  assert.equal(openedTabs[0].tab.location.href, "https://accounts.google.com/o/oauth2/auth?state=REDACTED");
  assert.match(row().textContent ?? "", /Finish signing in in the new tab, then paste the code/);
  assert.equal(document.activeElement, row().querySelector("input"), "the paste box is focused");
});

test("Antigravity: a blocked popup, or a failed start, leaves the link or closes the blank tab", async () => {
  popupBlocked = true;
  await mount();
  const row = () => document.querySelector('[data-provider="antigravity"]') as HTMLElement;
  await click(row().querySelector('[aria-label="Connect Antigravity"]')!);
  assert.equal(openedTabs.length, 0);
  assert.ok(row().querySelector("a[href^='https://accounts.google.com/']"), "the sign-in link is shown");
  assert.doesNotMatch(row().textContent ?? "", /Finish signing in in the new tab/);
});

test("Antigravity: when starting the sign-in fails, the blank tab is closed", async () => {
  failT3Start = true;
  await mount();
  const row = () => document.querySelector('[data-provider="antigravity"]') as HTMLElement;
  await click(row().querySelector('[aria-label="Connect Antigravity"]')!);
  assert.equal(openedTabs.length, 1);
  assert.equal(openedTabs[0].tab.closed, true);
});
