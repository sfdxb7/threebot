// T3 Code's newer RPCs, each behind feature detection (shared/t3-features.mts), with answers checked before
// the app sees them. Against an older T3 every method fails with `T3FeatureUnsupportedError` once, quietly,
// and then without asking T3 again until the cache expires. Routes turn that error into a fallback answer.
//
// Transport: the same Effect RPC calls `T3Client.call` / `T3Adapter.call` make (server/t3rpc.mts). Nothing here
// opens a socket; the gateway passes its own `call`, `stream` and `http`.

import { randomUUID } from "node:crypto";
import {
  T3FeatureUnsupportedError, T3_FEATURES, T3_FEATURE_IDS, createT3FeatureCache, isMethodNotFound,
  type T3FeatureCache, type T3FeatureId, type T3FeatureMap,
} from "../shared/t3-features.mts";

export type T3Call = (tag: string, payload: object, timeoutMs?: number) => Promise<unknown>;
export type T3StreamHandle = { done: Promise<unknown>; cancel: () => void };
export type T3Stream = (tag: string, payload: object, onItem: (item: unknown) => void) => Promise<T3StreamHandle>;
/** Authenticated HTTP to T3 (`/api/...`), answering the raw response so audio can stream through. */
export type T3Http = (path: string, init?: RequestInit) => Promise<Response>;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown, max = 500) => typeof value === "string" ? value.slice(0, max) : "";
const optStr = (value: unknown, max = 500) => typeof value === "string" && value ? value.slice(0, max) : null;
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
const list = (value: unknown, key: string): unknown[] =>
  Array.isArray(value) ? value : isRecord(value) && Array.isArray(value[key]) ? value[key] as unknown[] : [];
const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });

/** An address a browser may open: http(s) only, so a `javascript:` URL from anywhere never reaches a link. */
export function safeUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 8192) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch { return null; }
}

// ---------- provider auth ----------

export type ProviderAuthStep =
  | { kind: "oauth"; authorizationUrl: string; pasteCallback: boolean }
  | { kind: "device-code"; userCode: string; verificationUri: string; expiresAt: string | null }
  | { kind: "api-key"; label: string; helpUrl: string | null }
  | { kind: "progress"; message: string }
  | { kind: "done"; account: string | null }
  | { kind: "error"; message: string };

/**
 * T3's sign-in state as `provider.auth.start` / `.respond` / `.complete` answer and `provider.auth.subscribe`
 * streams it (T3 Code 0.1.15: `{ instanceId, phase, flowId, authorizationUrl, expiresAt, message, interaction }`),
 * read as the one step the app shows. `interaction` is what T3 waits for; its id (and, for a paste box, the
 * field name) go back with the answer. Unsafe links read as no link.
 */
export type T3AuthState = { flowId: string | null; step: ProviderAuthStep | null; interaction: { id: string; field: string | null } | null };
export function readAuthState(raw: unknown): T3AuthState {
  const state = isRecord(raw) ? raw : {};
  const phase = str(state.phase, 20);
  const message = optStr(state.message, 300);
  const flowId = optStr(state.flowId, 128);
  const asked = isRecord(state.interaction) && str(state.interaction.id, 128) ? state.interaction : null;
  const fields = asked && Array.isArray(asked.fields) ? asked.fields.filter(isRecord) : [];
  const interaction = asked ? { id: str(asked.id, 128), field: fields.length ? str(fields[0].name, 128) || null : null } : null;
  const step = ((): ProviderAuthStep | null => {
    if (phase === "succeeded") return { kind: "done", account: null };
    if (phase === "failed" || phase === "cancelled") return { kind: "error", message: message || "The sign-in didn't finish." };
    if (phase === "idle" || !phase) return null;
    if (phase === "waiting") {
      const url = safeUrl(asked?.url ?? state.authorizationUrl);
      if (asked?.type === "deviceCode" && url && str(asked.userCode, 256)) return { kind: "device-code", userCode: str(asked.userCode, 256), verificationUri: url, expiresAt: optStr(state.expiresAt, 64) };
      if (asked?.type === "credentials") return { kind: "api-key", label: str(fields[0]?.label, 120) || "Code", helpUrl: null };
      if (url) return { kind: "oauth", authorizationUrl: url, pasteCallback: asked?.acceptsCallback === true };
    }
    return { kind: "progress", message: message || "Checking…" };
  })();
  return { flowId, step, interaction };
}

/** T3's own words for a failed call (`ProviderSetupError.detail`), when it sent any. They carry no secrets. */
export function t3ErrorDetail(error: unknown): string | null {
  const causes = (error as { cause?: unknown } | null)?.cause;
  for (const cause of Array.isArray(causes) ? causes : []) {
    const detail = isRecord(cause) && isRecord(cause.error) ? cause.error.detail ?? cause.error.message : null;
    if (typeof detail === "string" && detail.trim()) return detail.trim().slice(0, 300);
  }
  return null;
}

export type ProviderAuthStatus = "starting" | "waiting" | "verifying" | "signed-in" | "failed" | "cancelled";
export type ProviderAuthSession = {
  id: string;
  provider: string;
  status: ProviderAuthStatus;
  step: ProviderAuthStep | null;
  error: string | null;
  updatedAt: number;
};
export type ProviderAuthEvent =
  | { type: "step"; step: ProviderAuthStep }
  | { type: "respond" }
  | { type: "complete" }
  | { type: "fail"; message: string }
  | { type: "cancel" };

const TERMINAL = new Set<ProviderAuthStatus>(["signed-in", "failed", "cancelled"]);
export const isAuthFinished = (status: ProviderAuthStatus) => TERMINAL.has(status);

/**
 * The sign-in state machine. A finished session never changes again; an event that doesn't fit the
 * current state (say, a response before T3 asked for anything) leaves it as it is.
 */
export function providerAuthTransition(session: ProviderAuthSession, event: ProviderAuthEvent, at: number = Date.now()): ProviderAuthSession {
  if (TERMINAL.has(session.status)) return session;
  const next = (patch: Partial<ProviderAuthSession>): ProviderAuthSession => ({ ...session, ...patch, updatedAt: at });
  switch (event.type) {
    case "step": {
      const { step } = event;
      if (step.kind === "done") return next({ status: "signed-in", step, error: null });
      if (step.kind === "error") return next({ status: "failed", step, error: step.message });
      if (step.kind === "progress") return next({ status: "verifying", step });
      return next({ status: "waiting", step, error: null });
    }
    case "respond":
      return session.status === "waiting" && (session.step?.kind === "api-key" || session.step?.kind === "oauth") ? next({ status: "verifying" }) : session;
    case "complete":
      return session.status === "waiting" || session.status === "verifying" ? next({ status: "verifying" }) : session;
    case "fail":
      return next({ status: "failed", error: event.message.slice(0, 300) || "The sign-in didn't finish." });
    case "cancel":
      return next({ status: "cancelled" });
  }
}

/** How to install and sign in by hand, for a T3 Code without `provider.install.*` / `provider.auth.*`. */
export type ProviderCliFallback = { provider: string; install: string | null; signIn: string | null; note: string };
const CLI_FALLBACKS: Record<string, { install: string; signIn: string }> = {
  claudeAgent: { install: "npm install -g @anthropic-ai/claude-code", signIn: "claude /login" },
  codex: { install: "npm install -g @openai/codex", signIn: "codex login" },
  opencode: { install: "npm install -g opencode-ai", signIn: "opencode auth login" },
};
export function providerCliFallback(provider: string): ProviderCliFallback {
  const known = CLI_FALLBACKS[provider];
  return known
    ? { provider, ...known, note: "Run these on the machine T3 Code runs on, then restart T3 Code." }
    : { provider, install: null, signIn: null, note: "Install and sign in from T3 Code → Settings → Providers." };
}

// ---------- answers ----------

export type InstallableProvider = { provider: string; label: string; installed: boolean; signedIn: boolean; authMethods: string[] };
export type ProviderInstallState = { id: string; provider: string; status: "running" | "done" | "failed"; message: string | null };
export type AgentMcpServerImport = {
  /** Where T3 found it: claude, codex, cursor, grok, opencode, … */
  agent: string;
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  url?: string;
  /** Values the user must type before importing (T3 never reads another agent's secrets). */
  valuesToEnter: string[];
  /** `${ENV}` names the definition reads from the environment. */
  envReferences: string[];
};
export type AgentSession = { id: string; agent: string; title: string; workspaceRoot: string | null; messageCount: number; updatedAt: string | null };
export type AcpRegistryProvider = { id: string; name: string; description: string; enabled: boolean; installed: boolean };
export type ProviderUsageLimit = {
  instanceId: string;
  label: string;
  window: string;
  used: number | null;
  limit: number | null;
  /** 0..1 */
  fraction: number | null;
  resetsAt: string | null;
  resetCredits: number;
};
export type GuestShareLink = { id: string; threadId: string; url: string; mode: "read-only" | "moderated"; expiresAt: string | null };
export type WorkflowStep = { id: string; title: string; status: string; hook: string | null };
export type WorkflowView = { id: string; title: string; status: string; progress: number | null; steps: WorkflowStep[] };
export type SpeechTuning = { vocabulary: string[]; acceleration: number; postPrompt: string };
export type HostResources = { cpuPercent: number | null; memoryUsedBytes: number | null; memoryTotalBytes: number | null; diskFreeBytes: number | null; load: number | null };

const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
export function envReferences(...values: unknown[]): string[] {
  const names = new Set<string>();
  const visit = (value: unknown) => {
    if (typeof value === "string") for (const match of value.matchAll(ENV_REFERENCE)) names.add(match[1]);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (isRecord(value)) Object.values(value).forEach(visit);
  };
  values.forEach(visit);
  return [...names].sort();
}

export function readAgentMcpServer(raw: unknown): AgentMcpServerImport | null {
  if (!isRecord(raw)) return null;
  const name = str(raw.name, 120);
  const agent = str(raw.agent ?? raw.source, 40).toLowerCase();
  if (!name || !agent) return null;
  const transportRaw = isRecord(raw.transport) ? raw.transport : raw;
  const type = String(transportRaw.type ?? (transportRaw.command ? "stdio" : "http")).toLowerCase();
  const transport: AgentMcpServerImport["transport"] = type === "stdio" ? "stdio" : type === "sse" ? "sse" : "http";
  const command = optStr(transportRaw.command, 500) ?? undefined;
  const args = Array.isArray(transportRaw.args) ? transportRaw.args.map((arg) => String(arg).slice(0, 500)).slice(0, 64) : undefined;
  const url = transport === "stdio" ? undefined : safeUrl(transportRaw.url) ?? undefined;
  if (transport === "stdio" ? !command : !url) return null;
  const valuesToEnter = Array.isArray(raw.valuesToEnter) ? raw.valuesToEnter.map((value) => str(value, 120)).filter(Boolean).slice(0, 32) : [];
  return {
    agent, name, transport, ...(command ? { command } : {}), ...(args ? { args } : {}), ...(url ? { url } : {}),
    valuesToEnter, envReferences: envReferences(transportRaw.env, transportRaw.headers, args, url),
  };
}

export function readUsageLimit(raw: unknown): ProviderUsageLimit | null {
  if (!isRecord(raw)) return null;
  const instanceId = str(raw.instanceId ?? raw.provider, 120);
  if (!instanceId) return null;
  const used = num(raw.used), limit = num(raw.limit);
  const given = num(raw.fraction ?? raw.usedFraction);
  const fraction = given !== null ? Math.min(1, Math.max(0, given)) : used !== null && limit ? Math.min(1, Math.max(0, used / limit)) : null;
  const resetsAt = optStr(raw.resetsAt, 64);
  return {
    instanceId, label: str(raw.label ?? raw.displayName, 120) || instanceId, window: str(raw.window, 60) || "usage",
    used, limit, fraction, resetsAt: resetsAt && !Number.isNaN(Date.parse(resetsAt)) ? resetsAt : null,
    resetCredits: Math.max(0, Math.floor(num(raw.resetCredits) ?? 0)),
  };
}

function readWorkflow(raw: unknown): WorkflowView | null {
  if (!isRecord(raw) || !str(raw.id)) return null;
  const steps = list(raw.steps, "steps").flatMap((step, index): WorkflowStep[] => isRecord(step)
    ? [{ id: str(step.id, 120) || String(index), title: str(step.title ?? step.name, 200) || `Step ${index + 1}`, status: str(step.status, 40) || "pending", hook: optStr(step.hook ?? step.hookStatus, 60) }]
    : []);
  const done = steps.filter((step) => step.status === "completed" || step.status === "done").length;
  const progress = num(raw.progress) ?? (steps.length ? done / steps.length : null);
  return { id: str(raw.id, 120), title: str(raw.title ?? raw.name, 200) || "Workflow", status: str(raw.status, 40) || "running", progress: progress === null ? null : Math.min(1, Math.max(0, progress)), steps };
}

function readSpeechTuning(raw: unknown): SpeechTuning {
  const source = isRecord(raw) ? isRecord(raw.tuning) ? raw.tuning : raw : {};
  const acceleration = num(source.acceleration);
  return {
    vocabulary: Array.isArray(source.vocabulary) ? source.vocabulary.map((word) => str(word, 80).trim()).filter(Boolean).slice(0, 200) : [],
    acceleration: acceleration === null ? 1 : Math.min(2, Math.max(0.5, acceleration)),
    postPrompt: str(source.postPrompt, 2000),
  };
}

/** Speech tuning as the user typed it, cleaned for T3. */
export function cleanSpeechTuning(raw: unknown): SpeechTuning {
  const tuning = readSpeechTuning(raw);
  return { ...tuning, vocabulary: [...new Set(tuning.vocabulary)] };
}

// ---------- the client ----------

export type T3ExtendedRpcOptions = {
  call: T3Call;
  stream?: T3Stream;
  http?: T3Http;
  /** T3's environment descriptor capabilities, when known. */
  descriptor?: () => Promise<Record<string, unknown> | null | undefined>;
  cache?: T3FeatureCache;
  /** How long a feature probe waits before reading as "unknown". */
  probeTimeoutMs?: number;
  /** Waits between looks while T3 turns a provider on or installs it (tests pass a fast one). */
  sleep?: (ms: number) => Promise<void>;
};

export function createT3ExtendedRpc(options: T3ExtendedRpcOptions) {
  const { call, stream, http } = options;
  const cache = options.cache ?? createT3FeatureCache();
  const probeTimeoutMs = options.probeTimeoutMs ?? 4000;
  const guarded = <T,>(feature: T3FeatureId, tag: string, payload: object = {}, timeoutMs = 15_000) =>
    cache.guard(feature, () => call(tag, payload, timeoutMs)) as Promise<T>;

  /** A dispatched command an older T3 doesn't know answers with a schema error, not a missing method. */
  const dispatchGuarded = (feature: T3FeatureId, command: Record<string, unknown>) => cache.guard(feature, async () => {
    try { return await call("orchestration.dispatchCommand", { commandId: randomUUID(), ...command }); }
    catch (error) {
      if (/unknown command|unsupported command|invalid command type|Expected .*"type"/i.test(String((error as Error)?.message ?? ""))) throw Object.assign(new Error("method not found"), { code: -32601 });
      throw error;
    }
  });

  /** Every feature's state. With `probe`, asks T3 about each unknown feature that has a read-only probe. */
  async function features(input: { probe?: boolean } = {}): Promise<T3FeatureMap> {
    if (options.descriptor) cache.fromDescriptor(await options.descriptor().catch(() => null));
    if (input.probe) {
      await Promise.all(T3_FEATURE_IDS.map(async (id) => {
        const probe = T3_FEATURES[id].probe;
        if (!probe || cache.get(id) !== "unknown") return;
        await cache.guard(id, () => call(probe, {}, probeTimeoutMs)).catch(() => undefined);
      }));
    }
    return cache.snapshot();
  }

  // P0: provider install & auth
  const providerInstall = {
    async list(): Promise<InstallableProvider[]> {
      const value = await guarded<unknown>("providerInstall", "provider.install.list");
      return list(value, "providers").flatMap((raw): InstallableProvider[] => isRecord(raw) && str(raw.provider ?? raw.driver)
        ? [{ provider: str(raw.provider ?? raw.driver, 60), label: str(raw.label ?? raw.displayName, 120) || str(raw.provider ?? raw.driver, 60), installed: raw.installed === true, signedIn: raw.signedIn === true, authMethods: Array.isArray(raw.authMethods) ? raw.authMethods.map((m) => str(m, 30)).filter(Boolean) : [] }]
        : []);
    },
    async start(provider: string): Promise<ProviderInstallState> {
      const value = await guarded<unknown>("providerInstall", "provider.install.start", { provider }, 60_000);
      return readInstallState(value, provider);
    },
    async status(id: string, provider: string): Promise<ProviderInstallState> {
      return readInstallState(await guarded<unknown>("providerInstall", "provider.install.status", { id }), provider);
    },
  };

  // T3 lists each provider instance in server.getConfig: `{ instanceId, driver, enabled, installed, setup? }`.
  const providerOf = async (instanceId: string) => {
    const config = await call("server.getConfig", {}, 10_000);
    return list(isRecord(config) ? config.providers : null, "providers").find((p): p is Record<string, unknown> => isRecord(p) && p.instanceId === instanceId) ?? null;
  };
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const waitFor = async (instanceId: string, ready: (p: Record<string, unknown>) => boolean, timeoutMs: number, error: string) => {
    for (const until = Date.now() + timeoutMs; ;) {
      const p = await providerOf(instanceId);
      if (p && ready(p)) return;
      if (Date.now() >= until) throw failure(error, 504);
      await sleep(1000);
    }
  };

  // T3 Code 0.1.15's sign-in RPCs, keyed by provider instance and flow (see readAuthState).
  const providerAuth = {
    /**
     * Make an instance ready to sign in. T3 refuses a sign-in for a disabled instance (Grok Build and
     * Antigravity come disabled), and Antigravity signs in through the runtime T3 installs for it.
     */
    prepare: (instanceId: string): Promise<void> => cache.guard("providerAuth", async () => {
      const p = await providerOf(instanceId);
      if (!p) return; // T3 says so itself when the sign-in starts
      if (p.enabled !== true) {
        await call("server.updateSettings", { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId, instance: { driver: str(p.driver, 60) || instanceId, enabled: true } } }, 15_000);
        await waitFor(instanceId, (next) => next.enabled === true, 15_000, "T3 Code didn't turn that provider on. Try again.");
      }
      if (p.installed === false && isRecord(p.setup) && p.setup.canInstall === true) {
        await call("provider.install.start", { instanceId }, 30_000);
        await waitFor(instanceId, (next) => next.installed === true, 85_000, "T3 Code is still installing that provider. Try again in a minute.");
      }
    }),
    async start(instanceId: string, methodId?: string): Promise<T3AuthState> {
      // "client": the link opens in the person's browser, not on this server.
      return readAuthState(await guarded<unknown>("providerAuth", "provider.auth.start", { instanceId, ...(methodId ? { methodId } : {}), callbackMode: "client" }, 30_000));
    },
    /** A pasted code, for the field T3 asked for. */
    async respond(instanceId: string, flowId: string, interaction: { id: string; field: string | null }, value: string): Promise<T3AuthState> {
      const response = { type: "credentials", values: { [interaction.field ?? "code"]: value } };
      return readAuthState(await guarded<unknown>("providerAuth", "provider.auth.respond", { instanceId, flowId, interactionId: interaction.id, response }, 30_000));
    },
    /** The address the sign-in page ended on, for a flow that takes it back. */
    async complete(instanceId: string, flowId: string, callbackUrl: string): Promise<T3AuthState> {
      return readAuthState(await guarded<unknown>("providerAuth", "provider.auth.complete", { instanceId, flowId, callbackUrl }, 30_000));
    },
    async cancel(instanceId: string, flowId: string): Promise<void> {
      await guarded("providerAuth", "provider.auth.cancel", { instanceId, flowId });
    },
    /** T3's live state, or null when this transport can't stream (the app polls instead). */
    async subscribe(instanceId: string, onState: (state: T3AuthState) => void): Promise<T3StreamHandle | null> {
      if (!stream || cache.get("providerAuth") === "unsupported") return null;
      return stream("provider.auth.subscribe", { instanceId }, (item) => onState(readAuthState(item))).catch(() => null);
    },
  };

  // P0: T3 Labs MCP Gateway
  const mcpGateway = {
    async status(): Promise<{ supported: boolean; enabled: boolean }> {
      try {
        const value = await guarded<unknown>("mcpGateway", "mcpGateway.servers");
        return { supported: true, enabled: isRecord(value) && typeof value.enabled === "boolean" ? value.enabled : true };
      } catch (error) {
        if (error instanceof T3FeatureUnsupportedError) return { supported: false, enabled: false };
        throw error;
      }
    },
    async setEnabled(enabled: boolean): Promise<{ enabled: boolean }> {
      if (cache.get("mcpGateway") === "unsupported") throw new T3FeatureUnsupportedError("mcpGateway");
      await call("server.updateSettings", { patch: { mcpGatewayEnabled: enabled } });
      return { enabled };
    },
  };

  // P0: importers backed by T3
  const agentMcpServers = async (): Promise<AgentMcpServerImport[]> =>
    list(await guarded<unknown>("agentMcpServers", "tools.agentMcpServers", {}, 20_000), "servers").flatMap((raw) => readAgentMcpServer(raw) ?? []);

  const agentSessions = {
    async scan(): Promise<AgentSession[]> {
      const value = await guarded<unknown>("agentSessions", "agentSessions.scan", {}, 60_000);
      return list(value, "sessions").flatMap((raw): AgentSession[] => isRecord(raw) && str(raw.id) && str(raw.agent)
        ? [{ id: str(raw.id, 200), agent: str(raw.agent, 40), title: str(raw.title, 200) || "Untitled session", workspaceRoot: optStr(raw.workspaceRoot ?? raw.cwd, 1000), messageCount: Math.max(0, Math.floor(num(raw.messageCount) ?? 0)), updatedAt: optStr(raw.updatedAt, 64) }]
        : []);
    },
    async import(ids: string[]): Promise<{ imported: Array<{ id: string; threadId: string }> }> {
      const value = await guarded<unknown>("agentSessions", "agentSessions.import", { ids }, 120_000);
      return { imported: list(value, "imported").flatMap((raw) => isRecord(raw) && str(raw.id) && str(raw.threadId) ? [{ id: str(raw.id, 200), threadId: str(raw.threadId, 200) }] : []) };
    },
  };

  const acpRegistry = {
    async list(): Promise<AcpRegistryProvider[]> {
      const value = await guarded<unknown>("acpRegistry", "server.listAcpRegistryProviders");
      return list(value, "providers").flatMap((raw): AcpRegistryProvider[] => isRecord(raw) && str(raw.id)
        ? [{ id: str(raw.id, 120), name: str(raw.name, 120) || str(raw.id, 120), description: str(raw.description, 500), enabled: raw.enabled === true, installed: raw.installed === true }]
        : []);
    },
    async set(id: string, enabled: boolean): Promise<void> {
      await guarded("acpRegistry", "server.setAcpRegistryProvider", { id, enabled }, 60_000);
    },
  };

  // P1
  const usageLimits = async (): Promise<ProviderUsageLimit[]> =>
    list(await guarded<unknown>("providerUsageLimits", "server.getProviderUsageLimits"), "limits").flatMap((raw) => readUsageLimit(raw) ?? []);
  const consumeResetCredit = async (instanceId: string): Promise<{ consumed: boolean }> => {
    const value = await guarded<unknown>("consumeResetCredit", "provider.consumeResetCredit", { instanceId });
    return { consumed: !isRecord(value) || value.consumed !== false };
  };

  const mcpApps = {
    callTool: (input: { threadId: string; server: string; tool: string; arguments: Record<string, unknown> }) =>
      guarded<unknown>("mcpApps", "mcpApps.callTool", input, 60_000),
    readResource: (input: { threadId: string; server: string; uri: string }) => guarded<unknown>("mcpApps", "mcpApps.readResource", input),
    updateModelContext: (input: { threadId: string; server: string; context: unknown }) => guarded<unknown>("mcpApps", "mcpApps.updateModelContext", input),
  };

  /** T3's own voice synthesis, or null when this T3 has none (the app reads aloud in the browser). */
  async function synthesize(input: { text: string; voice?: string; timings?: boolean }): Promise<Response | null> {
    if (!http || cache.get("readAloud") === "unsupported") return null;
    try {
      const res = await http("/api/voice/synthesis/audio", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: input.text, ...(input.voice ? { voice: input.voice } : {}), timings: input.timings !== false }) });
      if (res.status === 404 || res.status === 405 || res.status === 501) { cache.set("readAloud", "unsupported"); return null; }
      if (!res.ok) return null;
      cache.set("readAloud", "supported");
      return res;
    } catch (error) {
      if (isMethodNotFound(error)) cache.set("readAloud", "unsupported");
      return null;
    }
  }

  // P2
  const guestShare = {
    async create(input: { threadId: string; mode: "read-only" | "moderated"; hours?: number }): Promise<GuestShareLink> {
      const hours = Math.min(24, Math.max(1, Math.floor(input.hours ?? 24)));
      const value = await guarded<unknown>("guestShare", "guestShare.create", { threadId: input.threadId, mode: input.mode, expiresInHours: hours });
      const link = readGuestShare(value, input.threadId);
      if (!link) throw failure("T3 Code didn't return a share link.", 502);
      return link;
    },
    async list(threadId?: string): Promise<GuestShareLink[]> {
      return list(await guarded<unknown>("guestShare", "guestShare.list", threadId ? { threadId } : {}), "links").flatMap((raw) => readGuestShare(raw, threadId ?? "") ?? []);
    },
    async revoke(id: string): Promise<void> { await guarded("guestShare", "guestShare.revoke", { id }); },
  };

  const workflows = {
    async list(threadId?: string): Promise<WorkflowView[]> {
      return list(await guarded<unknown>("workflows", "workflows.list", threadId ? { threadId } : {}), "workflows").flatMap((raw) => readWorkflow(raw) ?? []);
    },
  };

  const speechTuning = {
    get: async (): Promise<SpeechTuning> => readSpeechTuning(await guarded<unknown>("speechTuning", "voice.getSpeechTuning")),
    set: async (tuning: unknown): Promise<SpeechTuning> => {
      const clean = cleanSpeechTuning(tuning);
      await guarded("speechTuning", "voice.setSpeechTuning", clean);
      return clean;
    },
  };

  const threads = {
    /** `until: null` snoozes until the user wakes the thread. */
    snooze: (threadId: string, until: string | null) => dispatchGuarded("threadSnooze", { type: "thread.snooze.set", threadId, until }),
    setTags: (threadId: string, tags: string[]) => dispatchGuarded("threadTags", { type: "thread.tags.set", threadId, tags: cleanTags(tags) }),
  };

  async function hostResources(): Promise<HostResources> {
    const value = await guarded<unknown>("hostResources", "server.getHostResources", {}, 8000);
    const record = isRecord(value) ? value : {};
    const memory = isRecord(record.memory) ? record.memory : {};
    return {
      cpuPercent: num(record.cpuPercent ?? (isRecord(record.cpu) ? record.cpu.percent : undefined)),
      memoryUsedBytes: num(record.memoryUsedBytes ?? memory.used),
      memoryTotalBytes: num(record.memoryTotalBytes ?? memory.total),
      diskFreeBytes: num(record.diskFreeBytes ?? (isRecord(record.disk) ? record.disk.free : undefined)),
      load: num(record.load ?? (Array.isArray(record.loadAverage) ? record.loadAverage[0] : undefined)),
    };
  }

  return {
    cache, features, providerInstall, providerAuth, mcpGateway, agentMcpServers, agentSessions, acpRegistry,
    usageLimits, consumeResetCredit, mcpApps, synthesize, guestShare, workflows, speechTuning, threads, hostResources,
  };
}
export type T3ExtendedRpc = ReturnType<typeof createT3ExtendedRpc>;

function readInstallState(value: unknown, provider: string): ProviderInstallState {
  const record = isRecord(value) ? value : {};
  const status = record.status === "done" || record.status === "failed" ? record.status : "running";
  return { id: str(record.id ?? record.installId, 200) || randomUUID(), provider, status, message: optStr(record.message, 500) };
}

function readGuestShare(raw: unknown, threadId: string): GuestShareLink | null {
  if (!isRecord(raw)) return null;
  const url = safeUrl(raw.url);
  if (!url || !str(raw.id)) return null;
  return { id: str(raw.id, 200), threadId: str(raw.threadId, 200) || threadId, url, mode: raw.mode === "moderated" ? "moderated" : "read-only", expiresAt: optStr(raw.expiresAt, 64) };
}

/** Tags as T3 stores them: trimmed, lowercase, unique, up to 12 of up to 32 characters. */
export function cleanTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out = new Set<string>();
  for (const tag of tags) {
    const clean = String(tag).trim().toLowerCase().replace(/\s+/g, "-").replace(/[^\p{L}\p{N}_-]/gu, "").slice(0, 32);
    if (clean) out.add(clean);
    if (out.size >= 12) break;
  }
  return [...out];
}

// ---------- provider auth sessions (server side) ----------

export type ProviderAuthListener = (session: ProviderAuthSession) => void;

/**
 * In-browser provider sign-ins the gateway is relaying. Each session follows `providerAuthTransition`;
 * listeners (the SSE relay) hear every change. A secret the user types (an API key) goes to T3 and is
 * never stored here, logged or sent back.
 */
export function createProviderAuthSessions(input: {
  rpc: Pick<T3ExtendedRpc, "providerAuth">;
  /** Runs once a sign-in succeeds, with its provider instance (the gateway refreshes T3's models). */
  onSignedIn?: (instanceId: string) => Promise<unknown> | void;
  now?: () => number;
  /** A finished session is forgotten after this long. */
  ttlMs?: number;
  maxSessions?: number;
}) {
  const { rpc } = input;
  const now = input.now ?? Date.now;
  const ttlMs = input.ttlMs ?? 15 * 60_000;
  const maxSessions = input.maxSessions ?? 20;
  type Entry = { session: ProviderAuthSession; flowId: string | null; interaction: T3AuthState["interaction"]; listeners: Set<ProviderAuthListener>; stream: T3StreamHandle | null };
  const sessions = new Map<string, Entry>();

  function sweep() {
    for (const [id, entry] of sessions) {
      if (now() - entry.session.updatedAt > ttlMs) { entry.stream?.cancel(); sessions.delete(id); }
    }
  }

  function apply(id: string, event: ProviderAuthEvent): ProviderAuthSession {
    const entry = sessions.get(id);
    if (!entry) throw failure("That sign-in has ended. Start again.", 404);
    const next = providerAuthTransition(entry.session, event, now());
    if (next !== entry.session) {
      entry.session = next;
      for (const listener of entry.listeners) { try { listener(next); } catch { /* a closed stream */ } }
      if (isAuthFinished(next.status)) { entry.stream?.cancel(); entry.stream = null; }
      if (next.status === "signed-in") void Promise.resolve(input.onSignedIn?.(next.provider)).catch(() => undefined);
    }
    return next;
  }

  /** Take T3's state: its flow and what it waits for, then its step. */
  function take(id: string, state: T3AuthState): ProviderAuthSession {
    const entry = entryOf(id);
    if (state.flowId && entry.flowId && state.flowId !== entry.flowId) return entry.session; // another flow's news
    if (state.flowId) entry.flowId = state.flowId;
    entry.interaction = state.interaction ?? entry.interaction;
    return state.step ? apply(id, { type: "step", step: state.step }) : entry.session;
  }

  function entryOf(id: string) {
    const entry = sessions.get(id);
    if (!entry) throw failure("That sign-in has ended. Start again.", 404);
    return entry;
  }

  async function start(provider: string, method?: string): Promise<ProviderAuthSession> {
    sweep();
    if (!/^[A-Za-z][\w.-]{0,59}$/.test(provider)) throw failure("Choose a provider.");
    if (sessions.size >= maxSessions) throw failure("Too many sign-ins are open. Finish or cancel one first.", 429);
    await rpc.providerAuth.prepare(provider);
    const state = await rpc.providerAuth.start(provider, method);
    const id = randomUUID();
    sessions.set(id, { session: { id, provider, status: "starting", step: null, error: null, updatedAt: now() }, flowId: state.flowId, interaction: state.interaction, listeners: new Set(), stream: null });
    take(id, state);
    const handle = await rpc.providerAuth.subscribe(provider, (next) => { if (sessions.has(id)) take(id, next); });
    const entry = sessions.get(id);
    if (entry && handle) {
      if (isAuthFinished(entry.session.status)) handle.cancel();
      else entry.stream = handle;
    }
    return entryOf(id).session;
  }

  async function respond(id: string, value: string): Promise<ProviderAuthSession> {
    const entry = entryOf(id);
    if (!entry.flowId || !entry.interaction) throw failure("This sign-in doesn't take an answer.");
    if (typeof value !== "string" || !value.trim() || value.length > 8192) throw failure("Paste the key or code.");
    const before = entry.session;
    const after = apply(id, { type: "respond" });
    if (after === before) throw failure("This sign-in isn't waiting for an answer.", 409);
    try {
      return take(id, await rpc.providerAuth.respond(entry.session.provider, entry.flowId, entry.interaction, value.trim()));
    } catch (error) {
      // T3's words can echo the key: say only that it failed.
      return apply(id, { type: "fail", message: error instanceof T3FeatureUnsupportedError ? error.message : "T3 Code didn't accept that. Check it and try again." });
    }
  }

  /** With the address the sign-in page ended on, hand it to T3. Without one, T3 finishes on its own. */
  async function complete(id: string, callbackUrl?: string): Promise<ProviderAuthSession> {
    const entry = entryOf(id);
    if (isAuthFinished(entry.session.status)) return entry.session;
    if (!entry.flowId) throw failure("This sign-in can't be completed from here.");
    const before = entry.session;
    if (apply(id, { type: "complete" }) === before) throw failure("This sign-in isn't waiting.", 409);
    if (!callbackUrl) return entryOf(id).session;
    try {
      return take(id, await rpc.providerAuth.complete(entry.session.provider, entry.flowId, callbackUrl));
    } catch (error) {
      return apply(id, { type: "fail", message: error instanceof T3FeatureUnsupportedError ? error.message : "The sign-in didn't finish. Try again." });
    }
  }

  async function cancel(id: string): Promise<ProviderAuthSession> {
    const entry = entryOf(id);
    if (!isAuthFinished(entry.session.status) && entry.flowId) await rpc.providerAuth.cancel(entry.session.provider, entry.flowId).catch(() => undefined);
    return apply(id, { type: "cancel" });
  }

  function listen(id: string, listener: ProviderAuthListener): () => void {
    const entry = entryOf(id);
    entry.listeners.add(listener);
    return () => { entry.listeners.delete(listener); };
  }

  return { start, respond, complete, cancel, listen, get: (id: string) => sessions.get(id)?.session ?? null, size: () => sessions.size };
}
export type ProviderAuthSessions = ReturnType<typeof createProviderAuthSessions>;
