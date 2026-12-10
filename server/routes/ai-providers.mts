// Routes for AI provider CLI authentication: /api/providers/cli-auth/*
// Requires the same auth middleware as other gateway endpoints (Cloudflare Access JWT check).
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";
import { ProviderCliAuthManager, type ProviderCliAuthSession } from "../provider-cli-auth.mts";

const ID = "([a-f0-9-]{36})";

export type AiProviderRoutesOptions = {
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
  /** Get T3 providers list to show auth status. */
  getT3Providers?: () => Promise<Array<{ instanceId: string; label: string; status: string; enabled: boolean; authStatus?: string }>>;
  /** Trigger T3 to reload providers after successful auth. */
  refreshT3Providers?: () => Promise<void>;
  /** SSE keep-alive period. */
  heartbeatMs?: number;
};

const manager = new ProviderCliAuthManager();

export function createAiProviderRoutes(options: AiProviderRoutesOptions) {
  const { send, readBody, requireJson } = options;
  const heartbeatMs = options.heartbeatMs ?? 25_000;
  const router = createRouter();

  const safe = (handler: (ctx: RouteContext) => Promise<unknown>) => async (ctx: RouteContext) => {
    try {
      return send(ctx.res, 200, await handler(ctx), { "cache-control": "no-store" });
    } catch (error) {
      const status = Number((error as { status?: number }).status) || 500;
      const message = error instanceof Error ? error.message : "Something went wrong";
      return send(ctx.res, status, { error: message });
    }
  };

  const body = async (req: IncomingMessage, limit = 64 * 1024): Promise<Record<string, unknown>> => {
    requireJson(req);
    const value = await readBody(req, limit);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw Object.assign(new Error("Send a JSON object."), { status: 400 });
    }
    return value as Record<string, unknown>;
  };

  // GET /api/providers/status - List all known providers with their auth status
  router.get("/api/providers/status", safe(async () => {
    const providers = options.getT3Providers
      ? await options.getT3Providers().catch(() => [])
      : [];

    // Map to a simpler format for the UI
    return {
      providers: providers.map((p) => ({
        id: p.instanceId,
        label: p.label,
        status: p.status,
        enabled: p.enabled,
        // T3 says `auth.status: "authenticated"`; `status` is the instance's health ("disabled" when off).
        authenticated: p.authStatus ? p.authStatus === "authenticated" : p.status === "ready" || p.status === "authenticated",
      })),
    };
  }));

  // POST /api/providers/cli-auth/start - Start CLI device flow for a provider
  router.post("/api/providers/cli-auth/start", safe(async ({ req }) => {
    const data = await body(req);
    if (typeof data.provider !== "string" || !data.provider.trim()) {
      throw Object.assign(new Error("provider is required"), { status: 400 });
    }

    const session = await manager.start(data.provider.trim());
    return { session: redactSession(session) };
  }));

  // GET /api/providers/cli-auth/:id - Get current status of a login session
  router.get(new RegExp(`^/api/providers/cli-auth/${ID}$`), safe(async ({ match }) => {
    const session = manager.get(match![1]);
    if (!session) {
      throw Object.assign(new Error("Session not found"), { status: 404 });
    }
    return { session: redactSession(session) };
  }));

  // DELETE /api/providers/cli-auth/:id - Cancel a login session
  router.delete(new RegExp(`^/api/providers/cli-auth/${ID}$`), safe(async ({ match }) => {
    const session = manager.get(match![1]);
    if (!session) {
      throw Object.assign(new Error("Session not found"), { status: 404 });
    }
    manager.cancel(match![1]);
    return { cancelled: true };
  }));

  // POST /api/providers/cli-auth/:id/code - Send authorization code to stdin (Claude OAuth)
  router.post(new RegExp(`^/api/providers/cli-auth/${ID}/code$`), safe(async ({ req, match }) => {
    const data = await body(req);
    if (typeof data.code !== "string" || !data.code.trim()) {
      throw Object.assign(new Error("code is required"), { status: 400 });
    }

    const session = manager.get(match![1]);
    if (!session) {
      throw Object.assign(new Error("Session not found"), { status: 404 });
    }

    const sent = manager.sendCode(match![1], data.code.trim());
    if (!sent) {
      throw Object.assign(new Error("Failed to send code"), { status: 500 });
    }

    return { ok: true };
  }));

  // GET /api/providers/cli-auth/:id/events - SSE stream of session updates
  router.get(new RegExp(`^/api/providers/cli-auth/${ID}/events$`), ({ req, res, match }) => {
    const id = match![1];
    const current = manager.get(id);
    if (!current) {
      return send(res, 404, { error: "Session not found" });
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });

    let stop = () => {};
    const beat = setInterval(() => {
      try {
        res.write(": keep-alive\n\n");
      } catch {
        // closing
      }
    }, heartbeatMs);
    beat.unref?.();

    const close = async () => {
      clearInterval(beat);
      stop();
      try {
        // If session completed successfully, trigger T3 refresh
        const session = manager.get(id);
        if (session?.status === "signed-in" && options.refreshT3Providers) {
          await options.refreshT3Providers().catch(() => {
            // Ignore refresh errors
          });
        }
        res.end();
      } catch {
        // ended
      }
    };

    const write = (session: ProviderCliAuthSession) => {
      try {
        res.write(`event: session\ndata: ${JSON.stringify(redactSession(session))}\n\n`);
      } catch {
        // closing
      }
      if (isTerminal(session.status)) {
        // Close after a brief delay to let the client receive the final state
        setTimeout(close, 500);
      }
    };

    stop = manager.listen(id, write);
    req.on("close", close);

    // Send current state immediately
    write(current);
  });

  // POST /api/providers/refresh - Trigger T3 to reload providers
  router.post("/api/providers/refresh", safe(async () => {
    if (options.refreshT3Providers) {
      await options.refreshT3Providers();
    }
    return { refreshed: true };
  }));

  return { handle: router.handle };
}

function redactSession(session: ProviderCliAuthSession): Omit<ProviderCliAuthSession, "createdAt"> & { createdAt?: number } {
  // Don't expose createdAt to client, only updatedAt
  const { createdAt, ...rest } = session;
  return rest;
}

function isTerminal(status: string): boolean {
  return status === "signed-in" || status === "failed" || status === "timeout" || status === "cancelled";
}
