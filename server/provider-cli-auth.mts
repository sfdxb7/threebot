// CLI provider authentication: runs provider CLIs (codex login, claude auth login) in device flow mode,
// parses their verification URLs and codes, and polls until signed in.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

export type ProviderCliAuthStatus = "starting" | "waiting" | "verifying" | "signed-in" | "failed" | "timeout" | "cancelled";

export type ProviderCliAuthSession = {
  id: string;
  provider: string;
  status: ProviderCliAuthStatus;
  verificationUrl: string | null;
  userCode: string | null;
  needsCodeInput?: boolean; // True for Claude OAuth - user must paste code from browser
  error: string | null;
  createdAt: number;
  updatedAt: number;
};

type SessionListener = (session: ProviderCliAuthSession) => void;

type ActiveProcess = {
  session: ProviderCliAuthSession;
  process: ChildProcess | null;
  listeners: Set<SessionListener>;
  timeoutHandle: NodeJS.Timeout | null;
};

const CLI_CONFIGS: Record<string, { command: string; args: string[]; timeout: number }> = {
  codex: { command: "codex", args: ["login", "--device-auth"], timeout: 5 * 60_000 },
  claudeAgent: { command: "claude", args: ["auth", "login"], timeout: 5 * 60_000 },
};

// Regex patterns for parsing CLI output
const PATTERNS = {
  // Codex: device flow with separate URL and code
  // "Open this link in your browser: https://auth.openai.com/codex/device"
  // "2. Enter this one-time code (expires in 15 minutes)\n   TTMN-ED84A"
  codex: {
    url: /https?:\/\/[^\s\n]+/i,
    code: /Enter this one-time code[^)]*\)\s*([A-Z0-9]+-[A-Z0-9]+)/i,
  },
  // Claude: OAuth flow with URL containing authorization code
  // "If the browser didn't open, visit: https://claude.ai/oauth/authorize?..."
  // No separate code - the code is embedded in the URL
  claudeAgent: {
    url: /https?:\/\/[^\s\n]+/i,
    code: null, // OAuth flow has no separate code
  },
};

// Strip ANSI escape codes from CLI output
function stripAnsi(text: string): string {
  return text.replace(/\x1B\[[0-9;]*[A-Za-z]/g, "");
}

export class ProviderCliAuthManager {
  private sessions = new Map<string, ActiveProcess>();

  /**
   * Start a device flow login for a provider. Returns immediately with a session id.
   * The CLI process runs in the background and updates the session as output arrives.
   */
  async start(provider: string): Promise<ProviderCliAuthSession> {
    const config = CLI_CONFIGS[provider];
    if (!config) {
      throw Object.assign(new Error(`Provider ${provider} is not supported for CLI auth`), { status: 400 });
    }

    // Only one login per provider at a time
    const existing = Array.from(this.sessions.values()).find((p) => p.session.provider === provider && p.session.status !== "signed-in" && p.session.status !== "failed" && p.session.status !== "cancelled" && p.session.status !== "timeout");
    if (existing) {
      throw Object.assign(new Error(`A login for ${provider} is already in progress`), { status: 409 });
    }

    const id = randomUUID();
    const now = Date.now();
    const session: ProviderCliAuthSession = {
      id,
      provider,
      status: "starting",
      verificationUrl: null,
      userCode: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };

    const active: ActiveProcess = {
      session,
      process: null,
      listeners: new Set(),
      timeoutHandle: null,
    };

    this.sessions.set(id, active);

    // Spawn the CLI process
    try {
      const proc = spawn(config.command, config.args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
      });

      active.process = proc;

      let stdoutBuffer = "";
      let stderrBuffer = "";

      const redactSensitive = (text: string): string => {
        // Redact anything that looks like a token or secret (long alphanumeric strings)
        return text.replace(/[a-zA-Z0-9_-]{32,}/g, "[REDACTED]");
      };

      proc.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuffer += chunk.toString();
        this.parseOutput(id, stripAnsi(stdoutBuffer));
      });

      proc.stderr?.on("data", (chunk: Buffer) => {
        stderrBuffer += chunk.toString();
        // stderr might also have the URL and code, check it too
        this.parseOutput(id, stripAnsi(stderrBuffer));
      });

      proc.on("error", (err) => {
        this.updateSession(id, {
          status: "failed",
          error: `Failed to start ${config.command}: ${err.message}`,
        });
      });

      proc.on("exit", (code) => {
        const current = this.sessions.get(id);
        if (!current) return;

        if (code === 0 && current.session.status !== "signed-in") {
          // Successful exit without detecting signed-in state - assume success
          this.updateSession(id, {
            status: "signed-in",
            error: null,
          });
        } else if (code !== 0 && current.session.status !== "signed-in" && current.session.status !== "cancelled") {
          this.updateSession(id, {
            status: "failed",
            error: `Login process exited with code ${code}`,
          });
        }
      });

      // Set timeout
      active.timeoutHandle = setTimeout(() => {
        this.cancel(id);
        this.updateSession(id, {
          status: "timeout",
          error: "Login timed out",
        });
      }, config.timeout);

      this.updateSession(id, { status: "starting" });
    } catch (error) {
      this.updateSession(id, {
        status: "failed",
        error: error instanceof Error ? error.message : "Failed to start login process",
      });
    }

    return session;
  }

  /**
   * Parse CLI output and extract verification URL and user code.
   */
  private parseOutput(id: string, output: string): void {
    const active = this.sessions.get(id);
    if (!active) return;

    const { session } = active;
    const patterns = PATTERNS[session.provider as keyof typeof PATTERNS];
    if (!patterns) return;

    let updated = false;
    const patch: Partial<ProviderCliAuthSession> = {};

    // Extract URL
    if (!session.verificationUrl) {
      const urlMatch = output.match(patterns.url);
      if (urlMatch && urlMatch[1]) {
        patch.verificationUrl = urlMatch[1].trim();
        updated = true;
      }
    }

    // Extract code (if the provider uses device code flow)
    if (!session.userCode && patterns.code) {
      const codeMatch = output.match(patterns.code);
      if (codeMatch && codeMatch[1]) {
        const rawCode = codeMatch[1].trim();
        // Normalize code: remove spaces/dashes for display
        patch.userCode = rawCode.replace(/[\s-]/g, "");
        updated = true;
      }
    }

    // Check for success indicators
    if (output.includes("Successfully authenticated") || 
        output.includes("Authentication successful") ||
        output.includes("Signed in") ||
        output.includes("Login successful")) {
      patch.status = "signed-in";
      updated = true;
    }

    // Check for error indicators
    if (!session.error && (output.includes("Error:") || output.includes("Failed:") || output.includes("error:"))) {
      const errorMatch = output.match(/(?:Error|error|Failed):\s*(.+?)(?:\n|$)/);
      if (errorMatch) {
        patch.status = "failed";
        patch.error = errorMatch[1].trim().slice(0, 300);
        updated = true;
      }
    }

    // Check if Claude is waiting for code input from browser
    if (session.provider === "claudeAgent" && output.includes("Paste code here if prompted")) {
      patch.needsCodeInput = true;
      updated = true;
    }

    // If we got URL (and code if required), move to waiting
    // Claude OAuth needs user to paste code from browser
    // Codex device flow just polls (no stdin needed)
    const hasRequiredAuth = patch.verificationUrl && (patterns.code === null || patch.userCode);
    if (hasRequiredAuth && session.status === "starting") {
      patch.status = "waiting";
      updated = true;
    }

    if (updated) {
      this.updateSession(id, patch);
    }
  }

  /**
   * Get the current state of a session.
   */
  get(id: string): ProviderCliAuthSession | null {
    const active = this.sessions.get(id);
    return active ? { ...active.session } : null;
  }

  /**
   * Cancel a login session and kill its process.
   */
  cancel(id: string): void {
    const active = this.sessions.get(id);
    if (!active) return;

    if (active.timeoutHandle) {
      clearTimeout(active.timeoutHandle);
      active.timeoutHandle = null;
    }

    if (active.process && !active.process.killed) {
      active.process.kill("SIGTERM");
      // Give it a moment, then force kill
      setTimeout(() => {
        if (active.process && !active.process.killed) {
          active.process.kill("SIGKILL");
        }
      }, 1000);
    }

    this.updateSession(id, { status: "cancelled" });
  }

  /**
   * Send authorization code to stdin (for Claude OAuth flow).
   * Never logs the code.
   */
  sendCode(id: string, code: string): boolean {
    const active = this.sessions.get(id);
    if (!active || !active.process || !active.process.stdin) return false;

    try {
      active.process.stdin.write(code + "\n");
      this.updateSession(id, { status: "verifying" });
      return true;
    } catch (err) {
      this.updateSession(id, { 
        status: "failed", 
        error: "Failed to send code to CLI" 
      });
      return false;
    }
  }

  /**
   * Listen for updates to a session.
   */
  listen(id: string, listener: SessionListener): () => void {
    const active = this.sessions.get(id);
    if (!active) return () => {};

    active.listeners.add(listener);
    return () => {
      active.listeners.delete(listener);
    };
  }

  /**
   * Update a session and notify all listeners.
   */
  private updateSession(id: string, patch: Partial<ProviderCliAuthSession>): void {
    const active = this.sessions.get(id);
    if (!active) return;

    active.session = {
      ...active.session,
      ...patch,
      updatedAt: Date.now(),
    };

    // Notify all listeners
    for (const listener of active.listeners) {
      try {
        listener(active.session);
      } catch {
        // Ignore listener errors
      }
    }

    // Clean up terminal sessions after a delay
    if (this.isTerminal(active.session.status)) {
      if (active.timeoutHandle) {
        clearTimeout(active.timeoutHandle);
        active.timeoutHandle = null;
      }

      // Keep session for 5 minutes after completion for status checks
      setTimeout(() => {
        this.sessions.delete(id);
      }, 5 * 60_000);
    }
  }

  private isTerminal(status: ProviderCliAuthStatus): boolean {
    return status === "signed-in" || status === "failed" || status === "timeout" || status === "cancelled";
  }

  /**
   * Parse verification URL and code from CLI output (for testing).
   */
  static parseCliOutput(provider: string, output: string): { url: string | null; code: string | null } {
    const patterns = PATTERNS[provider as keyof typeof PATTERNS];
    if (!patterns) return { url: null, code: null };

    const urlMatch = output.match(patterns.url);
    const url = urlMatch?.[0]?.trim() || null;

    let code: string | null = null;
    if (patterns.code) {
      const codeMatch = output.match(patterns.code);
      if (codeMatch && codeMatch[1]) {
        const rawCode = codeMatch[1].trim();
        code = rawCode.replace(/[\s-]/g, "");
      }
    }

    return { url, code };
  }
}
