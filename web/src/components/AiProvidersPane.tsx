import { useState, useEffect, useRef } from "react";
import { useT } from "../i18n";
import { apiRequest } from "../lib/api";
import { Spinner } from "./ui";
import { ProviderConnect, openSignInTab, navigateSignInTab, closeSignInTab, signInTabOpened, type SignInTab } from "./AddProviderButton";
import { ExternalLink, Check, X, Clock, AlertCircle } from "lucide-react";

type ProviderStatus = {
  id: string;
  label: string;
  status: string;
  enabled: boolean;
  authenticated: boolean;
};

type CliAuthSession = {
  id: string;
  provider: string;
  status: string;
  verificationUrl: string | null;
  userCode: string | null;
  needsCodeInput?: boolean;
  error: string | null;
  updatedAt: number;
};

// Claude and Codex keep their sign-in in the CLI's own folder, so Threebot runs the CLI login. Grok Build
// (T3's `cursor` driver, the Cursor account) and Antigravity keep theirs inside T3 Code, so a CLI login
// here would never reach T3: T3 runs those sign-ins itself (`provider.auth.*`).
const CLI_SIGN_IN = new Set(["codex", "claudeAgent"]);
const T3_SIGN_IN = [
  { id: "cursor", name: "Grok Build (Cursor)", blurb: "Grok Build with your Cursor account." },
  { id: "antigravity", name: "Antigravity", blurb: "Google's Gemini models." },
];

export function AiProvidersPane() {
  const t = useT();
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<CliAuthSession | null>(null);
  const [codeInput, setCodeInput] = useState("");
  const [copied, setCopied] = useState(false);
  const tab = useRef<SignInTab | null>(null);
  const pasteBox = useRef<HTMLInputElement | null>(null);

  useEffect(() => () => closeSignInTab(tab.current), []);

  useEffect(() => {
    loadProviders();
  }, []);

  const loadProviders = async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await apiRequest<{ providers: ProviderStatus[] }>("/api/providers/status");
      setProviders(response.providers);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load providers");
    } finally {
      setLoading(false);
    }
  };

  const startCliAuth = async (provider: string) => {
    closeSignInTab(tab.current);
    tab.current = openSignInTab(); // synchronous, inside the click, so the browser allows it
    setCopied(false);
    try {
      const response = await apiRequest<{ session: CliAuthSession }>("/api/providers/cli-auth/start", {
        method: "POST",
        body: JSON.stringify({ provider }),
      });
      setActiveSession(response.session);
      if (response.session.verificationUrl) navigateSignInTab(tab.current, response.session.verificationUrl);
      pollSession(response.session.id);
    } catch (err) {
      closeSignInTab(tab.current);
      setError(err instanceof Error ? err.message : "Failed to start login");
    }
  };

  const pollSession = async (sessionId: string) => {
    const eventSource = new EventSource(`/api/providers/cli-auth/${sessionId}/events`);

    eventSource.addEventListener("session", (event) => {
      const session = JSON.parse(event.data) as CliAuthSession;
      setActiveSession(session);
      if (session.verificationUrl && (session.status === "starting" || session.status === "waiting")) {
        navigateSignInTab(tab.current, session.verificationUrl);
      }

      if (session.status === "signed-in") {
        eventSource.close();
        setTimeout(() => {
          setActiveSession(null);
          loadProviders();
        }, 2000);
      } else if (session.status === "failed" || session.status === "timeout" || session.status === "cancelled") {
        closeSignInTab(tab.current);
        eventSource.close();
        setTimeout(() => {
          setActiveSession(null);
        }, 3000);
      }
    });

    eventSource.onerror = () => {
      eventSource.close();
      setError("Connection lost. Please try again.");
      setActiveSession(null);
    };
  };

  const cancelSession = async () => {
    if (!activeSession) return;
    try {
      await apiRequest(`/api/providers/cli-auth/${activeSession.id}`, { method: "DELETE" });
      closeSignInTab(tab.current);
      setActiveSession(null);
      setCodeInput("");
    } catch (err) {
      console.error("Failed to cancel session:", err);
    }
  };

  const submitCode = async () => {
    if (!activeSession || !codeInput.trim()) return;
    try {
      await apiRequest(`/api/providers/cli-auth/${activeSession.id}/code`, {
        method: "POST",
        body: JSON.stringify({ code: codeInput.trim() }),
      });
      setCodeInput("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send code");
    }
  };

  const t3Connected = async () => {
    await apiRequest("/api/providers/refresh", { method: "POST", body: "{}" }).catch(() => {});
    await loadProviders();
  };

  const copyCode = (code: string) => {
    navigator.clipboard?.writeText(code).then(() => setCopied(true), () => {});
  };

  // Codex: copy the one-time code as soon as it shows, when the browser allows it without a click.
  const codexCode = activeSession?.status === "waiting" ? activeSession.userCode : null;
  useEffect(() => {
    if (codexCode) navigator.clipboard?.writeText(codexCode).then(() => setCopied(true), () => {});
  }, [codexCode]);
  // Claude: the code is pasted back here, so have the box ready.
  const claudePaste = activeSession?.status === "waiting" && Boolean(activeSession.verificationUrl) && activeSession.needsCodeInput === true;
  useEffect(() => { if (claudePaste) pasteBox.current?.focus(); }, [claudePaste]);
  const opened = signInTabOpened(tab.current);

  // T3 may not list a provider it hasn't set up, so the T3-owned ones always get a row.
  const rows: ProviderStatus[] = [
    ...providers,
    ...T3_SIGN_IN.filter((known) => !providers.some((provider) => provider.id === known.id))
      .map((known) => ({ id: known.id, label: known.name, status: "unauthenticated", enabled: true, authenticated: false })),
  ];
  const t3Blurb = new Map(T3_SIGN_IN.map((known) => [known.id, known.blurb]));

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Spinner />
      </div>
    );
  }

  if (error && !activeSession) {
    return (
      <div className="rounded-lg border border-danger/20 bg-danger/10 p-4 text-danger">
        <p>{error}</p>
        <button onClick={loadProviders} className="mt-2 text-sm underline">
          {t("common.retry")}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium">AI Providers</h3>
        <p className="mt-1 text-sm text-muted">
          Connect AI providers to use their models. Sign in with the same account T3 Code uses.
        </p>
      </div>

      {activeSession && (
        <div className="rounded-lg border border-line bg-hover p-4">
          <div className="flex items-start justify-between">
            <div className="flex-1">
              <h4 className="font-medium">Signing in to {activeSession.provider}</h4>

              {activeSession.status === "starting" && (
                <div className="mt-3 flex items-center gap-2 text-sm text-muted">
                  <Spinner size={16} />
                  <span>Starting...</span>
                </div>
              )}

              {activeSession.status === "waiting" && activeSession.verificationUrl && (
                <div className="mt-3 space-y-3">
                  {opened && (
                    <p className="text-sm font-medium" role="status">
                      {activeSession.userCode
                        ? <>Finish signing in in the new tab. Enter this code: <code className="font-mono text-base">{activeSession.userCode}</code></>
                        : activeSession.needsCodeInput
                          ? "Finish signing in in the new tab, then paste the code it gives you here."
                          : "Finish signing in in the new tab."}
                    </p>
                  )}
                  <div>
                    <p className="text-sm text-muted">{opened ? "Sign-in link:" : activeSession.userCode ? "1. Visit this URL:" : "Visit this URL in your browser:"}</p>
                    <a
                      href={activeSession.verificationUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-1 flex items-center gap-2 text-sm text-link hover:underline"
                    >
                      {activeSession.verificationUrl}
                      <ExternalLink className="size-4" />
                    </a>
                  </div>
                  {activeSession.userCode && (
                    <div>
                      <p className="text-sm text-muted">2. Enter this code:</p>
                      <div className="mt-1 flex items-center gap-2">
                        <code className="rounded bg-active px-3 py-1.5 font-mono text-lg tracking-wider">
                          {activeSession.userCode}
                        </code>
                        <button
                          onClick={() => copyCode(activeSession.userCode!)}
                          className="rounded px-2 py-1 text-xs hover:bg-active"
                        >
                          {copied ? "Copied" : t("common.copy")}
                        </button>
                      </div>
                    </div>
                  )}

                  {activeSession.needsCodeInput && (
                    <div className="mt-3">
                      <p className="text-sm text-muted">After authorizing, paste the code from the browser:</p>
                      <div className="mt-1 flex items-center gap-2">
                        <input
                          ref={pasteBox}
                          type="text"
                          value={codeInput}
                          onChange={(e) => setCodeInput(e.target.value)}
                          onKeyDown={(e) => e.key === "Enter" && submitCode()}
                          placeholder="Paste authorization code here"
                          className="flex-1 rounded border border-border bg-bg px-3 py-1.5 text-sm"
                        />
                        <button
                          onClick={submitCode}
                          disabled={!codeInput.trim()}
                          className="rounded bg-primary px-3 py-1.5 text-sm text-bg disabled:opacity-50"
                        >
                          Submit
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex items-center gap-2 text-sm text-muted">
                    <Clock className="size-4" />
                    <span>Waiting for you to complete signin...</span>
                  </div>
                </div>
              )}

              {activeSession.status === "verifying" && (
                <div className="mt-3 flex items-center gap-2 text-sm text-muted">
                  <Spinner size={16} />
                  <span>Verifying...</span>
                </div>
              )}

              {activeSession.status === "signed-in" && (
                <div className="mt-3 flex items-center gap-2 text-sm text-success">
                  <Check className="size-4" />
                  <span>Successfully signed in!</span>
                </div>
              )}

              {(activeSession.status === "failed" || activeSession.status === "timeout") && (
                <div className="mt-3 flex items-center gap-2 text-sm text-danger">
                  <X className="size-4" />
                  <span>{activeSession.error || "Sign in failed"}</span>
                </div>
              )}

              {activeSession.status === "cancelled" && (
                <div className="mt-3 flex items-center gap-2 text-sm text-muted">
                  <AlertCircle className="size-4" />
                  <span>Cancelled</span>
                </div>
              )}
            </div>

            {(activeSession.status === "waiting" || activeSession.status === "verifying") && (
              <button
                onClick={cancelSession}
                className="ml-4 rounded px-3 py-1.5 text-sm hover:bg-active"
              >
                {t("common.cancel")}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="space-y-3">
        {providers.length === 0 && (
          <p className="text-sm text-muted">No AI providers configured in T3 Code.</p>
        )}

        {rows.map((provider) => (
          !provider.authenticated && t3Blurb.has(provider.id) ? (
            <ProviderConnect
              key={provider.id}
              provider={{ id: provider.id, name: provider.label, blurb: t3Blurb.get(provider.id)! }}
              onConnected={() => void t3Connected()}
            />
          ) : (
          <div
            key={provider.id}
            className="flex items-center justify-between rounded-lg border border-line p-4"
          >
            <div>
              <h4 className="font-medium">{provider.label}</h4>
              <div className="mt-1 flex items-center gap-2">
                {provider.authenticated ? (
                  <span className="flex items-center gap-1 text-sm text-success">
                    <Check className="size-4" />
                    Signed in
                  </span>
                ) : (
                  <span className="text-sm text-muted">Not signed in</span>
                )}
                {!provider.enabled && (
                  <span className="text-sm text-muted">(Disabled)</span>
                )}
              </div>
            </div>

            {!provider.authenticated && CLI_SIGN_IN.has(provider.id) && (
              <button
                onClick={() => startCliAuth(provider.id)}
                disabled={!!activeSession}
                className="rounded bg-primary px-4 py-2 text-sm text-on-primary hover:bg-primary/90 disabled:opacity-50"
              >
                {t("common.connect")}
              </button>
            )}
          </div>
          )
        ))}
      </div>

      {error && activeSession && (
        <div className="rounded-lg border border-danger/20 bg-danger/10 p-3 text-sm text-danger">
          {error}
        </div>
      )}

      <div className="rounded-lg border border-line bg-hover p-4">
        <h4 className="text-sm font-medium">Other Providers</h4>
        <p className="mt-1 text-sm text-muted">
          To add or manage other AI providers, use T3 Code's Settings → Providers.
        </p>
      </div>
    </div>
  );
}
