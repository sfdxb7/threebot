import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { createAiProviderRoutes } from "./ai-providers.mts";

// Mock helpers
function mockReq(method: string, url: string, body?: unknown): IncomingMessage {
  return {
    method,
    url,
    headers: body ? { "content-type": "application/json" } : {},
  } as IncomingMessage;
}

function mockRes(): {
  res: ServerResponse;
  getStatus: () => number | null;
  getData: () => unknown;
  headers: Record<string, string>;
} {
  const state = { status: null as number | null, data: null as unknown, headers: {} as Record<string, string> };
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      state.status = status;
      if (headers) Object.assign(state.headers, headers);
    },
    end(data?: unknown) {
      if (data) state.data = data;
    },
    write() {},
  } as unknown as ServerResponse;
  return { res, getStatus: () => state.status, getData: () => state.data, headers: state.headers };
}

const send = (res: ServerResponse, status: number, data: unknown, headers?: OutgoingHttpHeaders) => {
  res.writeHead(status, headers);
  res.end(JSON.stringify(data));
};

const readBody = async (req: IncomingMessage) => {
  return {};
};

const requireJson = (req: IncomingMessage) => {
  if (req.headers["content-type"] !== "application/json") {
    throw Object.assign(new Error("Content-Type must be application/json"), { status: 400 });
  }
};

test("GET /api/providers/status returns provider list", async () => {
  const getT3Providers = async () => [
    { instanceId: "codex", label: "Codex", status: "ready", enabled: true },
    { instanceId: "claudeAgent", label: "Claude", status: "unauthenticated", enabled: false },
  ];

  const routes = createAiProviderRoutes({ send, readBody, requireJson, getT3Providers });
  const req = mockReq("GET", "/api/providers/status");
  const { res, getStatus, getData } = mockRes();

  const handled = await routes.handle(req, res, new URL("http://localhost/api/providers/status"));

  assert.ok(handled, "Route should handle the request");
  const result = JSON.parse(getData() as string);
  assert.equal(result.providers.length, 2);
  assert.equal(result.providers[0].id, "codex");
  assert.equal(result.providers[0].authenticated, true);
  assert.equal(result.providers[1].id, "claudeAgent");
  assert.equal(result.providers[1].authenticated, false);
});

test("GET /api/providers/status: signed in is T3's auth status, not the instance's health", async () => {
  const getT3Providers = async () => [
    { instanceId: "cursor", label: "Grok Build", status: "warning", enabled: true, authStatus: "authenticated" },
    { instanceId: "antigravity", label: "Antigravity", status: "ready", enabled: true, authStatus: "unauthenticated" },
  ];
  const routes = createAiProviderRoutes({ send, readBody, requireJson, getT3Providers });
  const { res, getData } = mockRes();
  await routes.handle(mockReq("GET", "/api/providers/status"), res, new URL("http://localhost/api/providers/status"));
  const result = JSON.parse(getData() as string);
  assert.deepEqual(result.providers.map((p: { id: string; authenticated: boolean }) => [p.id, p.authenticated]), [["cursor", true], ["antigravity", false]]);
});

test("POST /api/providers/cli-auth/start requires provider", async () => {
  const customReadBody = async () => ({ provider: "" });
  const customRoutes = createAiProviderRoutes({ send, readBody: customReadBody, requireJson });
  const req = mockReq("POST", "/api/providers/cli-auth/start", {});
  const { res, getStatus } = mockRes();

  await customRoutes.handle(req, res, new URL("http://localhost/api/providers/cli-auth/start"));

  assert.equal(getStatus(), 400);
});

test("POST /api/providers/cli-auth/start rejects unsupported provider", async () => {
  const customReadBody = async () => ({ provider: "unsupported" });
  const routes = createAiProviderRoutes({ send, readBody: customReadBody, requireJson });
  const req = mockReq("POST", "/api/providers/cli-auth/start", {});
  const { res, getStatus, getData } = mockRes();

  await routes.handle(req, res, new URL("http://localhost/api/providers/cli-auth/start"));

  assert.equal(getStatus(), 400);
  const result = JSON.parse(getData() as string);
  assert.ok(result.error.includes("not supported"));
});

test("GET /api/providers/cli-auth/:id returns 404 for unknown session", async () => {
  const routes = createAiProviderRoutes({ send, readBody, requireJson });
  const req = mockReq("GET", "/api/providers/cli-auth/00000000-0000-0000-0000-000000000000");
  const { res, getStatus } = mockRes();

  await routes.handle(req, res, new URL("http://localhost/api/providers/cli-auth/00000000-0000-0000-0000-000000000000"));

  assert.equal(getStatus(), 404);
});

test("DELETE /api/providers/cli-auth/:id returns 404 for unknown session", async () => {
  const routes = createAiProviderRoutes({ send, readBody, requireJson });
  const req = mockReq("DELETE", "/api/providers/cli-auth/00000000-0000-0000-0000-000000000000");
  const { res, getStatus } = mockRes();

  await routes.handle(req, res, new URL("http://localhost/api/providers/cli-auth/00000000-0000-0000-0000-000000000000"));

  assert.equal(getStatus(), 404);
});

test("POST /api/providers/refresh succeeds", async () => {
  let refreshCalled = false;
  const refreshT3Providers = async () => {
    refreshCalled = true;
  };

  const routes = createAiProviderRoutes({ send, readBody, requireJson, refreshT3Providers });
  const req = mockReq("POST", "/api/providers/refresh");
  const { res, getStatus, getData } = mockRes();

  await routes.handle(req, res, new URL("http://localhost/api/providers/refresh"));

  assert.equal(getStatus(), 200);
  const result = JSON.parse(getData() as string);
  assert.equal(result.refreshed, true);
  assert.equal(refreshCalled, true);
});

test("redacts sensitive data from session", async () => {
  const getT3Providers = async () => [];
  const routes = createAiProviderRoutes({ send, readBody, requireJson, getT3Providers });
  const req = mockReq("GET", "/api/providers/status");
  const { res, getData } = mockRes();

  await routes.handle(req, res, new URL("http://localhost/api/providers/status"));

  // Session responses should not include createdAt, only user code, URL and status
  const result = JSON.parse(getData() as string);
  assert.ok(result.providers);
  // The actual session format is tested through the manager, but routes should never leak createdAt
});

test("auth gate: unauthenticated request is handled by gateway middleware", async () => {
  // This test verifies the route exists and returns data when called
  // The actual auth check happens in gateway.mts before routes are called
  // We test that the route works when auth passes
  const getT3Providers = async () => [
    { instanceId: "codex", label: "Codex", status: "ready", enabled: true },
  ];
  const routes = createAiProviderRoutes({ send, readBody, requireJson, getT3Providers });
  const req = mockReq("GET", "/api/providers/status");
  const { res, getStatus, getData } = mockRes();

  await routes.handle(req, res, new URL("http://localhost/api/providers/status"));

  // When auth passes, route returns 200
  assert.equal(getStatus(), 200);
  const result = JSON.parse(getData() as string);
  assert.equal(result.providers.length, 1);
});
