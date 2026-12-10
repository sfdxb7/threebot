// "+ Add provider": install and sign in to an AI account from the browser, through T3 Code's
// `provider.install.*` / `provider.auth.*`. On a T3 Code without them it shows the commands to run instead.
// `ProviderConnect` is the one-provider card the first-run wizard uses too.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Check, ChevronDown, ChevronRight, Copy, ExternalLink, Plus } from "lucide-react";
import { Modal, Pill, Spinner } from "./ui";
import { useApp } from "../store";
import { copyText } from "../lib/t3";
import { FEATURED_ACCOUNTS, OTHER_ACCOUNTS, type AccountProvider } from "../lib/firstRun";
import { t3Extensions, watchProviderAuth, type ProviderAuthSession, type ProviderCliFallback } from "../lib/t3Extensions";

type CardState =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "session"; session: ProviderAuthSession }
  | { kind: "fallback"; fallback: ProviderCliFallback }
  | { kind: "error"; message: string };

const finished = (session: ProviderAuthSession) => session.status === "signed-in" || session.status === "failed" || session.status === "cancelled";

function CommandLine({ label, command }: { label: string; command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-2">
      <p className="text-[12px] text-muted">{label}</p>
      <div className="mt-1 flex items-center gap-2 rounded-lg border border-line bg-elevated/60 py-1 ps-2 pe-1">
        <code className="min-w-0 flex-1 truncate font-mono text-[12px]">{command}</code>
        <button type="button" aria-label={`Copy: ${command}`} className="grid size-7 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-fg"
          onClick={() => void copyText(command).then(() => setCopied(true), () => {})}>
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        </button>
      </div>
    </div>
  );
}

/** One provider's connect card: start, follow T3's steps, end signed in (or with the CLI fallback). */
export function ProviderConnect({ provider, onConnected, alreadyConnected = false, compact = false }: { provider: AccountProvider; onConnected?: (provider: string) => void; alreadyConnected?: boolean; compact?: boolean }) {
  const [state, setState] = useState<CardState>({ kind: "idle" });
  const [answer, setAnswer] = useState("");
  const stopWatching = useRef<(() => void) | null>(null);
  const announced = useRef(false);
  useEffect(() => () => stopWatching.current?.(), []);

  const show = (session: ProviderAuthSession) => {
    setState({ kind: "session", session });
    if (session.status === "signed-in" && !announced.current) { announced.current = true; onConnected?.(provider.id); }
    if (finished(session)) { stopWatching.current?.(); stopWatching.current = null; }
  };
  const run = async (work: () => Promise<{ session: ProviderAuthSession }>) => {
    try { show((await work()).session); setAnswer(""); }
    catch (error) { setState({ kind: "error", message: error instanceof Error ? error.message : "That didn't work. Try again." }); }
  };
  const start = async () => {
    setState({ kind: "busy" });
    announced.current = false;
    try {
      const result = await t3Extensions.authStart(provider.id);
      if (!result.supported) { setState({ kind: "fallback", fallback: result.fallback }); return; }
      show(result.session);
      if (!finished(result.session)) { stopWatching.current?.(); stopWatching.current = watchProviderAuth(result.session.id, show); }
    } catch (error) {
      setState({ kind: "error", message: error instanceof Error ? error.message : "Couldn't reach T3 Code." });
    }
  };

  const session = state.kind === "session" ? state.session : null;
  const step = session?.step ?? null;
  const signedIn = alreadyConnected || session?.status === "signed-in";
  return (
    <div className={clsx("rounded-2xl border bg-card p-3.5 text-fg transition-colors", signedIn ? "border-[color:var(--success,#3fa45b)]/60" : "border-line")} data-provider={provider.id}>
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[14px] font-medium text-fg">{provider.name}</p>
          {!compact && <p className="mt-0.5 text-[12.5px] leading-snug text-muted">{provider.blurb}</p>}
        </div>
        {signedIn ? <span className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--success,#3fa45b)_14%,transparent)] px-2.5 py-1 text-[12.5px] font-medium text-success" role="status"><Check size={13} aria-hidden="true" />Connected</span>
          : state.kind === "idle" || state.kind === "error" || session?.status === "failed" || session?.status === "cancelled"
            ? <Pill variant="soft" onClick={() => void start()} aria-label={`Connect ${provider.name}`}>{state.kind === "idle" ? "Connect" : "Try again"}</Pill>
            : state.kind === "busy" ? <Spinner /> : null}
      </div>

      {state.kind === "error" && <p className="mt-2 text-[12.5px] text-danger" role="alert">{state.message}</p>}
      {session?.status === "failed" && <p className="mt-2 text-[12.5px] text-danger" role="alert">{session.error ?? "The sign-in didn't finish."}</p>}

      {state.kind === "fallback" && (
        <div className="mt-2" data-fallback="cli">
          <p className="text-[12.5px] text-muted">This T3 Code can't sign in from here yet. {state.fallback.note}</p>
          {state.fallback.install && <CommandLine label="1. Install" command={state.fallback.install} />}
          {state.fallback.signIn && <CommandLine label="2. Sign in" command={state.fallback.signIn} />}
        </div>
      )}

      {session && !finished(session) && step && (
        <div className="mt-2 space-y-2">
          {step.kind === "oauth" && (
            <>
              <a href={step.authorizationUrl} target="_blank" rel="noopener noreferrer" className="inline-flex h-8 items-center gap-1.5 rounded-full bg-pill px-3.5 text-[13px] font-medium text-pill-fg hover:opacity-90">
                Open the sign-in page<ExternalLink size={13} aria-hidden="true" />
              </a>
              {step.pasteCallback ? (
                <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void run(() => t3Extensions.authComplete(session.id, answer.trim())); }}>
                  <input aria-label="Address the sign-in page ended on" value={answer} onChange={(event) => setAnswer(event.target.value)} placeholder="Paste the address you ended on"
                    className="min-w-0 flex-1 rounded-lg border border-line bg-transparent px-2 text-[13px] outline-none focus:border-line-strong" />
                  <Pill type="submit" disabled={!answer.trim()}>Finish</Pill>
                </form>
              ) : <Pill variant="soft" onClick={() => void run(() => t3Extensions.authComplete(session.id))}>I've signed in</Pill>}
            </>
          )}
          {step.kind === "device-code" && (
            <>
              <p className="text-[12.5px] text-muted">Open the page and enter this code:</p>
              <p className="font-mono text-[20px] tracking-widest" aria-label="Your code">{step.userCode}</p>
              <a href={step.verificationUri} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[13px] underline">{new URL(step.verificationUri).host}<ExternalLink size={12} aria-hidden="true" /></a>
              <div><Pill variant="soft" onClick={() => void run(() => t3Extensions.authComplete(session.id))}>I've approved it</Pill></div>
            </>
          )}
          {step.kind === "api-key" && (
            <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void run(() => t3Extensions.authRespond(session.id, answer)); }}>
              <input type="password" autoComplete="off" aria-label={step.label} value={answer} onChange={(event) => setAnswer(event.target.value)} placeholder={step.label}
                className="min-w-0 flex-1 rounded-lg border border-line bg-transparent px-2 text-[13px] outline-none focus:border-line-strong" />
              <Pill type="submit" disabled={!answer.trim()}>Save</Pill>
            </form>
          )}
          {step.kind === "progress" && <p className="flex items-center gap-2 text-[12.5px] text-muted" role="status"><Spinner size={12} />{step.message}</p>}
          <button type="button" className="text-[12px] text-muted underline" onClick={() => void run(() => t3Extensions.authCancel(session.id))}>Cancel</button>
        </div>
      )}
    </div>
  );
}

/** Claude and Codex up front, everything else folded under "Other accounts". */
export function ProviderAccountList({ onConnected, connectedIds }: { onConnected?: (provider: string) => void; connectedIds?: ReadonlySet<string> }) {
  const [others, setOthers] = useState(false);
  return (
    <div className="space-y-2.5">
      {FEATURED_ACCOUNTS.map((provider) => (
        <ProviderConnect key={provider.id} provider={provider} alreadyConnected={connectedIds?.has(provider.id)} onConnected={onConnected} />
      ))}
      <button type="button" aria-expanded={others} onClick={() => setOthers(!others)} className="flex items-center gap-1.5 pt-1 text-[13px] font-medium text-muted hover:text-fg">
        {others ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}Other accounts
      </button>
      {others && (
        <div className="space-y-2">
          {OTHER_ACCOUNTS.map((provider) => (
            <ProviderConnect key={provider.id} provider={provider} alreadyConnected={connectedIds?.has(provider.id)} onConnected={onConnected} compact />
          ))}
        </div>
      )}
    </div>
  );
}

/** The "+ Add provider" button for the model picker's footer. */
export function AddProviderButton({ className, onConnected }: { className?: string; onConnected?: (provider: string) => void }) {
  const [open, setOpen] = useState(false);
  const providers = useApp((s) => s.providers);
  const connectedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const p of providers) {
      if (p.enabled && p.status === "ready") {
        if (p.driver) ids.add(p.driver);
        if (p.instanceId) ids.add(p.instanceId);
      }
    }
    return ids;
  }, [providers]);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={clsx("inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] text-muted hover:bg-hover hover:text-fg", className)}>
        <Plus size={14} aria-hidden="true" />Add provider
      </button>
      {open && (
        <Modal onClose={() => setOpen(false)} title="Add provider" className="w-[440px]">
          <div className="dialog-body px-5 pb-5"><ProviderAccountList connectedIds={connectedIds} onConnected={onConnected} /></div>
        </Modal>
      )}
    </>
  );
}
