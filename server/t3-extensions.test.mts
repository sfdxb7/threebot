import assert from "node:assert/strict";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import {
  T3FeatureUnsupportedError, createT3FeatureCache, isFeatureUnsupported, isMethodNotFound, readFeatureMap,
} from "../shared/t3-features.mts";
import {
  GATE_SCRIPT_EXAMPLE, GATE_STATE_ENV, MAX_FALLBACK_MODELS, gateDecision, normalizeFallbackModels, normalizeGate, normalizeRoutineAdvanced,
} from "../shared/routine-advanced.mts";
import {
  cleanTags, createProviderAuthSessions, createT3ExtendedRpc, providerAuthTransition, providerCliFallback, readAuthState, readUsageLimit, safeUrl,
  type ProviderAuthSession, type ProviderAuthStep, type T3Call,
} from "./t3-extended-rpc.mts";
import { createT3ExtensionRoutes } from "./routes/t3-extensions.mts";
import { createReadAloudRoutes, readTimings } from "./routes/read-aloud.mts";

const notFound = () => Object.assign(new Error("method not found"), { code: -32601 });
/** How Effect RPC reports an unknown tag through server/t3rpc.mts: a defect in the cause. */
const effectUnknownTag = () => Object.assign(new Error('defect: "Unknown request tag: provider.install.list"'), { cause: [{ _tag: "Die", defect: "Unknown request tag: provider.install.list" }] });

test("method-not-found is recognised in JSON-RPC, Effect RPC and plain words, and nothing else is", () => {
  assert.equal(isMethodNotFound({ code: -32601, message: "x" }), true);
  assert.equal(isMethodNotFound({ jsonrpc: "2.0", error: { code: -32601, message: "Method not found" } }), true);
  assert.equal(isMethodNotFound(effectUnknownTag()), true);
  assert.equal(isMethodNotFound({ cause: [{ _tag: "Die", defect: "Unknown request tag: x" }] }), true);
  assert.equal(isMethodNotFound(new Error("unknown rpc server.getHostResources")), true);
  assert.equal(isMethodNotFound({ status: 501 }), true);
  // Answers from a T3 that has the method.
  assert.equal(isMethodNotFound(new Error("thread not found")), false);
  assert.equal(isMethodNotFound(new Error("T3 timed out")), false);
  assert.equal(isMethodNotFound(null), false);
  assert.equal(isMethodNotFound({ cause: { cause: { cause: { cause: { cause: { cause: { cause: { cause: "method not found" } } } } } } } }), false, "deep chains stop");
});

test("a -32601 is cached: the feature reads unsupported, T3 isn't asked again until it expires, and other errors pass", async () => {
  let clock = 0;
  const cache = createT3FeatureCache({ now: () => clock, unsupportedTtlMs: 1000 });
  let calls = 0;
  const work = async () => { calls++; throw notFound(); };
  await assert.rejects(cache.guard("hostResources", work), (error: unknown) => isFeatureUnsupported(error) && error.feature === "hostResources");
  await assert.rejects(cache.guard("hostResources", work), T3FeatureUnsupportedError);
  assert.equal(calls, 1, "the second ask never reaches T3");
  assert.equal(cache.get("hostResources"), "unsupported");
  clock = 1001;
  assert.equal(cache.get("hostResources"), "unknown", "T3 may have updated: ask again");
  assert.equal(await cache.guard("hostResources", async () => "ok"), "ok");
  assert.equal(cache.get("hostResources"), "supported");
  await assert.rejects(cache.guard("workflows", async () => { throw new Error("database busy"); }), /database busy/);
  assert.equal(cache.get("workflows"), "unknown", "a failure inside T3 says nothing about support");
  // A feature that ships with another follows it until it's used itself.
  cache.set("providerUsageLimits", "unsupported");
  assert.equal(cache.get("consumeResetCredit"), "unsupported");
  cache.fromDescriptor({ consumeResetCredit: true, guestShare: "yes" });
  assert.equal(cache.get("consumeResetCredit"), "unsupported", "a cached refusal outranks a descriptor's claim");
  // T3 0.1.15 has provider.auth.* but no provider.install.list: sign-in doesn't follow install.
  cache.set("providerInstall", "unsupported");
  assert.equal(cache.get("providerAuth"), "unknown");
  assert.equal(cache.get("guestShare"), "unknown", "only `true` declares a feature");
  assert.deepEqual(readFeatureMap({ hostResources: "supported", workflows: "bogus" }).workflows, "unknown");
});

test("features({ probe }) asks each probe once, in parallel, and an older T3 just reads unsupported", async () => {
  const asked: string[] = [];
  const newer = new Set(["mcpGateway.servers", "server.getHostResources"]);
  const call: T3Call = async (tag) => { asked.push(tag); if (newer.has(tag)) return {}; throw effectUnknownTag(); };
  const rpc = createT3ExtendedRpc({ call, descriptor: async () => ({ mcpApps: true }) });
  const features = await rpc.features({ probe: true });
  assert.equal(features.mcpGateway, "supported");
  assert.equal(features.hostResources, "supported");
  assert.equal(features.providerInstall, "unsupported");
  assert.equal(features.providerAuth, "unknown", "no probe, and not implied by provider.install.list (T3 0.1.15 has one, not the other)");
  assert.equal(features.mcpApps, "supported", "declared by the descriptor");
  assert.equal(features.threadTags, "unknown", "no probe: detected on first use");
  const count = asked.length;
  await rpc.features({ probe: true });
  assert.equal(asked.length, count, "nothing is probed twice while cached");
  // Every call against the older T3 now fails the same quiet way.
  await assert.rejects(rpc.providerInstall.list(), T3FeatureUnsupportedError);
  assert.equal(asked.length, count);
});

test("the provider auth state machine moves forward only and stops once finished", () => {
  const start: ProviderAuthSession = { id: "s", provider: "codex", status: "starting", step: null, error: null, updatedAt: 0 };
  const key: ProviderAuthStep = { kind: "api-key", label: "OpenAI API key", helpUrl: null };
  assert.equal(providerAuthTransition(start, { type: "respond" }), start, "nothing was asked yet");
  const waiting = providerAuthTransition(start, { type: "step", step: key }, 1);
  assert.equal(waiting.status, "waiting");
  const verifying = providerAuthTransition(waiting, { type: "respond" }, 2);
  assert.equal(verifying.status, "verifying");
  const done = providerAuthTransition(verifying, { type: "step", step: { kind: "done", account: "me@example.test" } }, 3);
  assert.equal(done.status, "signed-in");
  assert.equal(providerAuthTransition(done, { type: "cancel" }), done, "a finished sign-in never changes");
  assert.equal(providerAuthTransition(done, { type: "fail", message: "x" }), done);
  const device = providerAuthTransition(start, { type: "step", step: { kind: "device-code", userCode: "ABCD-1234", verificationUri: "https://example.test/device", expiresAt: null } });
  assert.equal(providerAuthTransition(device, { type: "respond" }), device, "a device code is answered at the provider, not here");
  assert.equal(providerAuthTransition(device, { type: "complete" }).status, "verifying");
  const failed = providerAuthTransition(device, { type: "step", step: { kind: "error", message: "Code expired" } });
  assert.deepEqual([failed.status, failed.error], ["failed", "Code expired"]);
  assert.equal(providerAuthTransition(waiting, { type: "cancel" }).status, "cancelled");
});

// The sign-in states T3 Code 0.1.15 sends (`provider.auth.*` answers, `provider.auth.subscribe` items).
const GROK_URL = "https://cursor.com/loginDeepControl?challenge=abc";
const grokWaiting = { instanceId: "cursor", phase: "waiting", flowId: "flow-cursor", authorizationUrl: GROK_URL, expiresAt: null, message: "Open the Grok Build sign-in page and finish signing in.", credentialOwner: "t3", interaction: { type: "browser", id: "flow-cursor", url: GROK_URL, requiresConsent: false } };
const agyCode = { instanceId: "antigravity", phase: "waiting", flowId: "flow-antigravity", authorizationUrl: "https://accounts.google.com/o/oauth2/auth?x=1", message: "Open the Google sign-in link, then paste the code from the Antigravity page here.", interaction: { type: "credentials", id: "flow-antigravity", fields: [{ name: "code", label: "Code from the Antigravity page", secret: false }] } };

test("T3's sign-in states read as one step each; unsafe links don't", () => {
  assert.deepEqual(readAuthState(grokWaiting), { flowId: "flow-cursor", step: { kind: "oauth", authorizationUrl: GROK_URL, pasteCallback: false }, interaction: { id: "flow-cursor", field: null } });
  assert.deepEqual(readAuthState(agyCode).step, { kind: "api-key", label: "Code from the Antigravity page", helpUrl: null });
  assert.deepEqual(readAuthState(agyCode).interaction, { id: "flow-antigravity", field: "code" });
  const loopback = { ...agyCode, interaction: { type: "browser", id: "flow-antigravity", url: "https://accounts.google.com/o/oauth2/auth?x=1", requiresConsent: false, acceptsCallback: true } };
  assert.equal((readAuthState(loopback).step as { pasteCallback: boolean }).pasteCallback, true, "Antigravity's loopback flow takes the address back");
  assert.deepEqual(readAuthState({ instanceId: "codex", phase: "waiting", flowId: "f", interaction: { type: "deviceCode", id: "deviceCode", url: "https://auth.openai.com/codex/device", userCode: "ABCD-12345" } }).step,
    { kind: "device-code", userCode: "ABCD-12345", verificationUri: "https://auth.openai.com/codex/device", expiresAt: null });
  assert.equal(readAuthState({ ...grokWaiting, authorizationUrl: "javascript:alert(1)", interaction: { ...grokWaiting.interaction, url: "javascript:alert(1)" } }).step?.kind, "progress");
  assert.deepEqual(readAuthState({ phase: "starting", flowId: "f", message: "Starting Grok Build sign-in." }).step, { kind: "progress", message: "Starting Grok Build sign-in." });
  assert.deepEqual(readAuthState({ phase: "succeeded", flowId: "f" }).step, { kind: "done", account: null });
  assert.deepEqual(readAuthState({ phase: "failed", flowId: "f", message: "Grok Build sign-in expired." }).step, { kind: "error", message: "Grok Build sign-in expired." });
  assert.equal(readAuthState({ phase: "idle" }).step, null);
  assert.equal(readAuthState("nonsense").step, null);
  assert.equal(safeUrl("data:text/html,hi"), null);
  assert.equal(readUsageLimit({ instanceId: "codex", used: 50, limit: 200, resetsAt: "nope", resetCredits: 2.7 })?.fraction, 0.25);
  assert.equal(readUsageLimit({ instanceId: "codex", resetsAt: "nope" })?.resetsAt, null);
  assert.deepEqual(cleanTags([" Bug Fix ", "bug-fix", "ok!", "", ...Array.from({ length: 20 }, (_, i) => `t${i}`)]).slice(0, 3), ["bug-fix", "ok", "t0"]);
  assert.equal(cleanTags(Array.from({ length: 20 }, (_, i) => `t${i}`)).length, 12);
  assert.equal(providerCliFallback("codex").signIn, "codex login");
  assert.equal(providerCliFallback("muse").install, null);
  assert.equal(providerCliFallback("cursor").install, null, "T3 keeps the Grok Build sign-in itself: a Cursor CLI login never reaches it");
});

/** T3 Code 0.1.15 as the gateway sees it: provider instances, settings, managed installs and sign-in flows. */
function fakeT3(providers: Record<string, { driver: string; enabled: boolean; installed: boolean; canInstall?: boolean }>) {
  const sent: Array<[string, any]> = [];
  const streams = new Map<string, (item: unknown) => void>();
  const setupError = (instanceId: string, detail: string) =>
    Object.assign(new Error(JSON.stringify({ _tag: "ProviderSetupError", instanceId, detail })), { cause: [{ _tag: "Fail", error: { _tag: "ProviderSetupError", instanceId, operation: "start", detail } }] });
  const respond: { error?: Error } = {};
  const call: T3Call = async (tag, payload: any) => {
    sent.push([tag, payload]);
    const p = providers[payload?.instanceId ?? payload?.providerInstanceMutation?.instanceId];
    switch (tag) {
      case "server.getConfig":
        return { providers: Object.entries(providers).map(([instanceId, q]) => ({ instanceId, driver: q.driver, enabled: q.enabled, installed: q.installed, status: q.enabled ? "ready" : "disabled", setup: { canAuthenticate: true, canInstall: q.canInstall ?? false } })) };
      case "server.updateSettings":
        p.enabled = payload.providerInstanceMutation.instance.enabled;
        return {};
      case "provider.install.start":
        p.installed = true;
        return { driver: p.driver, phase: "succeeded" };
      case "provider.auth.start":
        if (!p) throw setupError(payload.instanceId, "This provider instance is no longer available.");
        if (!p.enabled) throw setupError(payload.instanceId, "Enable Grok Build before signing in.");
        if (!p.installed) throw setupError(payload.instanceId, "Antigravity did not respond. Its runtime may not run on this machine.");
        return { instanceId: payload.instanceId, phase: "starting", flowId: `flow-${payload.instanceId}`, message: "Starting sign-in." };
      case "provider.auth.respond":
        if (respond.error) throw respond.error;
        return { instanceId: payload.instanceId, phase: "verifying", flowId: payload.flowId, message: "Waiting for Google to finish sign-in." };
      case "provider.auth.cancel":
        return { instanceId: payload.instanceId, phase: "cancelled", flowId: payload.flowId };
    }
    return {};
  };
  const stream = async (_tag: string, payload: any, onItem: (item: unknown) => void) => {
    streams.set(payload.instanceId, onItem);
    return { done: Promise.resolve(), cancel: () => { streams.delete(payload.instanceId); } };
  };
  return { call, stream, sent, respond, push: (instanceId: string, item: unknown) => streams.get(instanceId)?.(item), tags: () => sent.map(([tag]) => tag) };
}

test("Grok Build: a disabled instance is turned on, the link comes over T3's stream, and the models refresh once signed in", async () => {
  const t3 = fakeT3({ cursor: { driver: "cursor", enabled: false, installed: true } });
  const refreshed: string[] = [];
  const auth = createProviderAuthSessions({ rpc: createT3ExtendedRpc({ call: t3.call, stream: t3.stream, sleep: async () => {} }), onSignedIn: (id) => { refreshed.push(id); } });
  const session = await auth.start("cursor");
  assert.deepEqual(t3.sent.find(([tag]) => tag === "server.updateSettings")?.[1], { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId: "cursor", instance: { driver: "cursor", enabled: true } } });
  assert.ok(t3.tags().indexOf("server.updateSettings") < t3.tags().indexOf("provider.auth.start"), "T3 refuses a sign-in for a disabled instance");
  assert.deepEqual(t3.sent.find(([tag]) => tag === "provider.auth.start")?.[1], { instanceId: "cursor", callbackMode: "client" });
  assert.equal(session.status, "verifying");
  t3.push("cursor", grokWaiting);
  assert.deepEqual(auth.get(session.id)?.step, { kind: "oauth", authorizationUrl: GROK_URL, pasteCallback: false });
  // "I've signed in" without an address: T3 finishes on its own, so nothing goes to provider.auth.complete.
  assert.equal((await auth.complete(session.id)).status, "verifying");
  assert.equal(t3.tags().includes("provider.auth.complete"), false);
  t3.push("cursor", { ...grokWaiting, flowId: "someone-elses-flow", phase: "failed" });
  assert.equal(auth.get(session.id)?.status, "verifying", "another flow's news is ignored");
  t3.push("cursor", { instanceId: "cursor", phase: "succeeded", flowId: "flow-cursor", message: "Signed in with Grok Build." });
  assert.equal(auth.get(session.id)?.status, "signed-in");
  assert.deepEqual(refreshed, ["cursor"]);
});

test("Antigravity: T3 installs its runtime first, the pasted code goes back as T3's field, and a key T3 echoes never leaks", async () => {
  const t3 = fakeT3({ antigravity: { driver: "antigravity", enabled: false, installed: false, canInstall: true } });
  const auth = createProviderAuthSessions({ rpc: createT3ExtendedRpc({ call: t3.call, stream: t3.stream, sleep: async () => {} }) });
  const session = await auth.start("antigravity");
  assert.deepEqual(t3.tags().filter((tag) => tag !== "server.getConfig"), ["server.updateSettings", "provider.install.start", "provider.auth.start"]);
  assert.deepEqual(t3.sent.find(([tag]) => tag === "provider.install.start")?.[1], { instanceId: "antigravity" });
  t3.push("antigravity", agyCode);
  assert.equal(auth.get(session.id)?.status, "waiting");
  const answered = await auth.respond(session.id, " 4/0AbCdEf ");
  assert.deepEqual(t3.sent.find(([tag]) => tag === "provider.auth.respond")?.[1], { instanceId: "antigravity", flowId: "flow-antigravity", interactionId: "flow-antigravity", response: { type: "credentials", values: { code: "4/0AbCdEf" } } });
  assert.equal(answered.status, "verifying");

  const SECRET = "sk-test-secret-value";
  t3.respond.error = new Error(`Invalid key ${SECRET}`);
  const again = await auth.start("antigravity");
  t3.push("antigravity", agyCode);
  const failed = await auth.respond(again.id, SECRET);
  assert.equal(failed.status, "failed");
  assert.doesNotMatch(JSON.stringify(failed), new RegExp(SECRET), "T3's echo of the key never reaches the app");

  const third = await auth.start("antigravity");
  assert.equal((await auth.cancel(third.id)).status, "cancelled");
  assert.deepEqual(t3.sent.findLast(([tag]) => tag === "provider.auth.cancel")?.[1], { instanceId: "antigravity", flowId: "flow-antigravity" });
  await assert.rejects(auth.respond("missing", "x"), /ended/);
});

// ---------- routes over a real socket ----------

async function serve(t: TestContext, handle: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    try { if (!(await handle(req, res, url))) { res.writeHead(404); res.end(); } }
    catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string | number | string[] | undefined> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}
const requireJson = () => {};
const post = (base: string, path: string, body: unknown = {}) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("routes: an older T3 gets the CLI fallback for sign-in, a hidden feature for reads, and 501 for actions", async (t) => {
  const call: T3Call = async () => { throw effectUnknownTag(); };
  const rpc = createT3ExtendedRpc({ call });
  const routes = createT3ExtensionRoutes({ rpc, auth: createProviderAuthSessions({ rpc }), send, readBody, requireJson });
  const base = await serve(t, routes.handle);
  const start = await (await post(base, "/api/t3/providers/auth/start", { provider: "claudeAgent" })).json();
  assert.equal(start.supported, false);
  assert.equal(start.fallback.install, "npm install -g @anthropic-ai/claude-code");
  const limits = await (await fetch(base + "/api/t3/usage-limits")).json();
  assert.deepEqual(limits, { supported: false, feature: "providerUsageLimits", limits: null });
  const share = await post(base, "/api/t3/guest-shares", { threadId: "thread-1" });
  assert.equal(share.status, 501);
  assert.equal((await share.json()).unsupported, true);
  const gateway = await (await fetch(base + "/api/t3/mcp-gateway")).json();
  assert.deepEqual(gateway, { supported: false, enabled: false });
  const features = await (await fetch(base + "/api/t3/features")).json();
  assert.equal(features.features.providerAuth, "unsupported");
});

test("routes: a T3 that refuses a sign-in answers with T3's reason, not a bare 500", async (t) => {
  const t3 = fakeT3({ antigravity: { driver: "antigravity", enabled: true, installed: false, canInstall: false } });
  const rpc = createT3ExtendedRpc({ call: t3.call, stream: t3.stream, sleep: async () => {} });
  const routes = createT3ExtensionRoutes({ rpc, auth: createProviderAuthSessions({ rpc }), send, readBody, requireJson });
  const base = await serve(t, routes.handle);
  const refused = await post(base, "/api/t3/providers/auth/start", { provider: "antigravity" });
  assert.equal(refused.status, 502);
  assert.deepEqual(await refused.json(), { error: "Antigravity did not respond. Its runtime may not run on this machine." });
  const missing = await post(base, "/api/t3/providers/auth/start", { provider: "kiro" });
  assert.deepEqual([missing.status, (await missing.json()).error], [502, "This provider instance is no longer available."]);
});

test("routes: a newer T3 relays the sign-in over SSE until it's done, and enables the MCP Gateway", async (t) => {
  const settings: unknown[] = [];
  const t3 = fakeT3({ antigravity: { driver: "antigravity", enabled: true, installed: true } });
  const call: T3Call = async (tag, payload) => {
    if (tag === "provider.auth.complete") return { instanceId: "antigravity", phase: "verifying", flowId: "flow-antigravity", message: "Waiting for Google to finish sign-in." };
    if (tag === "server.updateSettings") { settings.push(payload); return {}; }
    if (tag === "mcpGateway.servers") return { enabled: false, servers: [] };
    return t3.call(tag, payload);
  };
  const rpc = createT3ExtendedRpc({ call, stream: t3.stream, sleep: async () => {} });
  const routes = createT3ExtensionRoutes({ rpc, auth: createProviderAuthSessions({ rpc }), send, readBody, requireJson, heartbeatMs: 60_000 });
  const base = await serve(t, routes.handle);
  const { session } = await (await post(base, "/api/t3/providers/auth/start", { provider: "antigravity" })).json();
  const loopback = "https://accounts.google.com/o/oauth2/auth?x=1";
  t3.push("antigravity", { ...agyCode, interaction: { type: "browser", id: "flow-antigravity", url: loopback, requiresConsent: false, acceptsCallback: true } });

  const events = await fetch(`${base}/api/t3/providers/auth/${session.id}/events`);
  assert.equal(events.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const reader = events.body!.getReader();
  const statuses: string[] = [];
  const reading = (async () => {
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += new TextDecoder().decode(value);
      for (const match of buffer.matchAll(/data: (.+)\n/g)) statuses.push(JSON.parse(match[1]).status);
      buffer = buffer.slice(buffer.lastIndexOf("\n\n") + 2);
    }
  })();
  const completed = await (await post(base, `/api/t3/providers/auth/${session.id}/complete`, { callbackUrl: "http://localhost:1455/cb?code=x" })).json();
  assert.equal(completed.session.status, "verifying");
  t3.push("antigravity", { instanceId: "antigravity", phase: "succeeded", flowId: "flow-antigravity", message: "Signed in with Google." });
  await reading;
  // complete → verifying, then T3's progress, then done; the stream ends once the sign-in is finished.
  assert.deepEqual(statuses, ["waiting", "verifying", "verifying", "signed-in"]);

  assert.deepEqual(await (await fetch(base + "/api/t3/mcp-gateway")).json(), { supported: true, enabled: false });
  const enabled = await fetch(base + "/api/t3/mcp-gateway", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
  assert.deepEqual(await enabled.json(), { enabled: true });
  assert.deepEqual(settings, [{ patch: { mcpGatewayEnabled: true } }]);
});

test("routine fallback chains: deduped, capped at 6 models and 3 provider families, never the routine's own model", () => {
  const providers = [{ instanceId: "codex", driver: "codex" }, { instanceId: "codex-work", driver: "codex" }, { instanceId: "claude", driver: "claudeAgent" }, { instanceId: "gem", driver: "antigravity" }, { instanceId: "cur", driver: "cursor" }];
  const primary = { instanceId: "claude", model: "opus" };
  const chain = normalizeFallbackModels([
    { instanceId: "claude", model: "opus" }, { instanceId: "codex", model: "gpt" }, { instanceId: " codex ", model: "gpt " },
    { instanceId: "codex-work", model: "gpt" }, { instanceId: "gem", model: "neon" }, { instanceId: "", model: "x" },
  ], { primary, providers });
  assert.deepEqual(chain.value.map((ref) => `${ref.instanceId}/${ref.model}`), ["codex/gpt", "codex-work/gpt", "gem/neon"]);
  assert.deepEqual(chain.errors, ["Each fallback model needs a provider and a model."]);
  const tooMany = normalizeFallbackModels(Array.from({ length: 7 }, (_, i) => ({ instanceId: "codex", model: `m${i}` })), { providers });
  assert.deepEqual(tooMany.errors, [`Choose up to ${MAX_FALLBACK_MODELS} fallback models.`]);
  const families = normalizeFallbackModels([{ instanceId: "codex", model: "a" }, { instanceId: "claude", model: "b" }, { instanceId: "gem", model: "c" }, { instanceId: "cur", model: "d" }], { providers });
  assert.match(families.errors.join(), /up to 3 providers/);
  assert.equal(normalizeFallbackModels([{ instanceId: "codex", model: "a" }, { instanceId: "codex-work", model: "b" }], { providers }).errors.length, 0, "two accounts of one driver are one family");
  assert.deepEqual(normalizeFallbackModels("nope").errors, ["Fallback models must be a list."]);
});

test("gate scripts: validated, fail open, and documented with T3_GATE_STATE_FILE", () => {
  assert.deepEqual(normalizeGate("  \n ", undefined), { gateScript: null, gateTimeoutSeconds: 30, errors: [] });
  assert.deepEqual(normalizeGate("exit 1\r\n", "45").gateScript, "exit 1\n");
  assert.equal(normalizeGate("exit 1", "45").gateTimeoutSeconds, 45);
  assert.match(normalizeGate("exit 1", 0).errors.join(), /from 1 to 600/);
  assert.match(normalizeGate("exit 1", 1.5).errors.join(), /whole number/);
  assert.match(normalizeGate("a\u0000b", 10).errors.join(), /NUL/);
  assert.match(normalizeGate("x".repeat(17 * 1024), 10).errors.join(), /16 KB/);
  assert.match(normalizeGate(42, 10).errors.join(), /text/);
  assert.equal(gateDecision({ exitCode: 1 }), "skip");
  assert.equal(gateDecision({ exitCode: 0 }), "run");
  assert.equal(gateDecision({ exitCode: 2 }), "run", "a crashed gate wakes the model");
  assert.equal(gateDecision({ exitCode: 1, timedOut: true }), "run");
  assert.ok(GATE_SCRIPT_EXAMPLE.includes(`"$${GATE_STATE_ENV}"`));
  const all = normalizeRoutineAdvanced({ fallbackModels: [{ instanceId: "codex", model: "gpt" }], gateScript: GATE_SCRIPT_EXAMPLE, gateTimeoutSeconds: 20 });
  assert.deepEqual([all.errors, all.value.fallbackModels.length, all.value.gateTimeoutSeconds], [[], 1, 20]);
});

test("the routine check route validates against T3's providers", async (t) => {
  const rpc = createT3ExtendedRpc({ call: async () => ({}) });
  const routes = createT3ExtensionRoutes({ rpc, auth: createProviderAuthSessions({ rpc }), send, readBody, requireJson, providers: async () => [{ instanceId: "a", driver: "x" }, { instanceId: "b", driver: "y" }, { instanceId: "c", driver: "z" }, { instanceId: "d", driver: "w" }] });
  const base = await serve(t, routes.handle);
  const result = await (await post(base, "/api/t3/routines/advanced/check", { primary: { instanceId: "a", model: "m" }, fallbackModels: ["a", "b", "c", "d"].map((instanceId) => ({ instanceId, model: "m" })), gateTimeoutSeconds: 5 })).json();
  assert.equal(result.value.fallbackModels.length, 3, "the routine's own model is dropped");
  assert.deepEqual(result.errors, []);
});

test("read aloud: T3's voice with timings when it has one, the browser's otherwise", async (t) => {
  const audio = Buffer.from("ID3-fake-mp3").toString("base64");
  let mode: "json" | "audio" | "missing" = "json";
  let asked = 0;
  const rpc = createT3ExtendedRpc({
    call: async () => ({}),
    http: async (path) => {
      asked++;
      assert.equal(path, "/api/voice/synthesis/audio");
      if (mode === "missing") return new Response("not found", { status: 404 });
      if (mode === "audio") return new Response(Buffer.from("ID3"), { headers: { "content-type": "audio/mpeg" } });
      return Response.json({ audio, mimeType: "audio/mpeg", paragraphs: [{ start: 0, end: 1.5, text: "Hello there.", offset: 0 }], words: [{ start: 0.6, end: 1.2, text: "there", offset: 6 }, { start: 0, end: 0.5, text: "Hello", offset: 0 }, { start: 2, end: 1 }] });
    },
  });
  const routes = createReadAloudRoutes({ synthesize: rpc.synthesize, supported: () => rpc.cache.get("readAloud") !== "unsupported", send, readBody, requireJson });
  const base = await serve(t, routes.handle);
  const native = await (await post(base, "/api/read-aloud", { text: "Hello there." })).json();
  assert.equal(native.engine, "t3");
  assert.equal(native.audio, audio);
  assert.deepEqual(native.words.map((word: { text: string }) => word.text), ["Hello", "there"], "sorted, malformed timings dropped");
  const voiceAlias = await (await post(base, "/api/voice/read-aloud", { text: "Hello there." })).json();
  assert.equal(voiceAlias.engine, "t3");
  assert.equal(voiceAlias.audio, audio);
  mode = "audio";
  const bare = await (await post(base, "/api/read-aloud", { text: "Hi" })).json();
  assert.deepEqual([bare.engine, bare.mimeType, bare.words], ["t3", "audio/mpeg", []]);
  mode = "missing";
  assert.deepEqual(await (await post(base, "/api/read-aloud", { text: "Hi" })).json(), { engine: "browser", reason: "unsupported" });
  const before = asked;
  assert.deepEqual(await (await post(base, "/api/read-aloud", { text: "Hi again" })).json(), { engine: "browser", reason: "unsupported" });
  assert.equal(asked, before, "a T3 without synthesis isn't asked again");
  assert.equal((await post(base, "/api/read-aloud", { text: "" })).status, 400);
  assert.equal((await post(base, "/api/read-aloud", { text: "x".repeat(20_001) })).status, 413);
  assert.deepEqual(readTimings([{ start: -1, end: 2 }, null, { startSeconds: 1, endSeconds: 2, charOffset: 4 }]), [{ start: 1, end: 2, text: "", offset: 4 }]);
});
