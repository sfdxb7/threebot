// The first-run wizard: five short steps from nothing to a Bot you're chatting with (rules in lib/firstRun).
// Step 1 shows only while T3 Code doesn't answer; with T3 ready the wizard opens on step 2.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowLeft, Download, PartyPopper } from "lucide-react";
import { Avatar } from "./Avatar";
import { ProviderAccountList } from "./AddProviderButton";
import { Pill, Spinner } from "./ui";
import { createBot as createStoreBot, useApp } from "../store";
import { colorHex } from "../../../shared/avatar-color.mts";
import { t3http } from "../lib/t3";
import {
  AUTONOMY_LEVELS, DEFAULT_AUTONOMY, STARTER_TEMPLATES, T3_INSTALL_URL, WIZARD_STEP_TITLES,
  accentTint, autonomyInstructions, firstStep, greeting, nextStep, previousStep, rememberFirstRunDone, stepPosition, templateById,
  type AutonomyLevel, type WizardStep,
} from "../lib/firstRun";

export type WizardBot = { slug: string; name: string };
export type WizardBotInput = { name: string; label: string; instructions: string; shape: string; color: string };

const CHECK_T3_TIMEOUT_MS = 4_000;
const defaultCheckT3 = async (): Promise<boolean> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_T3_TIMEOUT_MS);
  try {
    await t3http("/.well-known/t3/environment", { signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
};
const defaultCreateBot = async (input: WizardBotInput): Promise<WizardBot> => {
  const bot = await createStoreBot(input);
  return { slug: bot.slug, name: bot.name };
};

export function FirstRunWizard({ onFinish, onOpenChat, onImport, onAutonomy, checkT3 = defaultCheckT3, createBot = defaultCreateBot }: {
  /** The wizard is done: with the Bot it made, or null when the user chose "Not now". */
  onFinish: (bot: WizardBot | null) => void;
  /** A starter prompt was picked: open the Bot's chat with it in the composer. */
  onOpenChat?: (bot: WizardBot, prompt: string) => void;
  /** "Import from existing agents" (ImportWorkspaceDialog). Hidden when not given. */
  onImport?: () => void;
  /** The chosen autonomy level, for the host to keep as a setting too. */
  onAutonomy?: (level: AutonomyLevel) => void;
  checkT3?: () => Promise<boolean>;
  createBot?: (input: WizardBotInput) => Promise<WizardBot>;
}) {
  const [t3Ready, setT3Ready] = useState<boolean | null>(null);
  const [connectShown, setConnectShown] = useState(false);
  const [step, setStep] = useState<WizardStep | null>(null);
  const [checking, setChecking] = useState(false);
  const [connected, setConnected] = useState<string[]>([]);
  const [autonomy, setAutonomy] = useState<AutonomyLevel>(DEFAULT_AUTONOMY);
  const [templateId, setTemplateId] = useState(STARTER_TEMPLATES[0].id);
  const [name, setName] = useState(STARTER_TEMPLATES[0].name);
  const [named, setNamed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bot, setBot] = useState<WizardBot | null>(null);

  // Asked once on open: a host passing a new function each render mustn't restart the wizard.
  const initialCheck = useRef(checkT3);
  useEffect(() => {
    let live = true;
    void initialCheck.current().catch(() => false).then((ready) => {
      if (!live) return;
      setT3Ready(ready);
      setConnectShown(!ready);
      setStep(firstStep(ready));
    });
    return () => { live = false; };
  }, []);

  const storeProviders = useApp((s) => s.providers);
  const readyProviders = useMemo(
    () => storeProviders.filter((p) => p.enabled && p.status === "ready"),
    [storeProviders],
  );
  const connectedIds = useMemo(() => {
    const ids = new Set<string>(connected);
    for (const p of readyProviders) {
      if (p.driver) ids.add(p.driver);
      if (p.instanceId) ids.add(p.instanceId);
    }
    return ids;
  }, [connected, readyProviders]);
  const hasConnectedAccount = connected.length > 0 || readyProviders.length > 0;

  const template = templateById(templateId);
  // Step 1 stays in this run's numbering once it was shown, even after T3 answers.
  const ready = t3Ready === true && !connectShown;
  const advance = () => { setError(null); if (step) setStep(nextStep(step, ready)); };
  const back = step ? previousStep(step, ready) : null;
  const finish = (made: WizardBot | null) => { rememberFirstRunDone(); onFinish(made); };

  // Always offer an Escape hatch while checking or stepping through setup (unless a creation request is in flight).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || busy) return;
      event.preventDefault();
      finish(step === "celebrate" ? bot : null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, step, bot]);

  const recheck = async () => {
    setChecking(true);
    const answer = await checkT3().catch(() => false);
    setChecking(false);
    if (answer) { setError(null); setT3Ready(true); setStep(nextStep("connect-t3", false)); }
    else setError("T3 Code still isn't answering. Start it, then check again.");
  };

  const create = async () => {
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const made = await createBot({
        name: name.trim(), label: template.label, shape: template.shape, color: template.color,
        instructions: `${template.instructions}\n\n${autonomyInstructions(autonomy)}`,
      });
      setBot(made);
      setStep("celebrate");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't create the Bot.");
    } finally { setBusy(false); }
  };

  const tinted = step === "bot" || step === "celebrate";
  const style: CSSProperties = {
    background: tinted ? accentTint(template.color) : "var(--bg-app)",
    transition: "background 400ms ease",
  };
  const position = step ? stepPosition(step, ready) : null;

  let body: ReactNode;
  if (!step) body = <p className="flex items-center gap-2 text-[14px] text-muted" role="status"><Spinner />Checking T3 Code…</p>;
  else if (step === "connect-t3") body = (
    <>
      <p className="text-[14px] leading-relaxed text-muted">Threebot runs on T3 Code. Install it on this machine (or start it if it's installed), then check again.</p>
      <div className="flex flex-wrap gap-2 pt-1">
        <a href={T3_INSTALL_URL} target="_blank" rel="noopener noreferrer" className="inline-flex h-9 items-center gap-1.5 rounded-full bg-pill px-4 text-[13px] font-medium text-pill-fg hover:opacity-90">
          <Download size={14} aria-hidden="true" />Get T3 Code
        </a>
        <Pill variant="soft" className="h-9 px-4" disabled={checking} onClick={() => void recheck()}>{checking ? "Checking…" : "Check again"}</Pill>
      </div>
    </>
  );
  else if (step === "account") body = (
    <>
      <p className="text-[14px] leading-relaxed text-muted">
        {readyProviders.length > 0
          ? `${readyProviders.length} AI ${readyProviders.length === 1 ? "account is" : "accounts are"} already ready in T3 Code. Continue now or connect another.`
          : "Your Bots think with your own AI account. Connect one to start; you can add more later."}
      </p>
      <ProviderAccountList connectedIds={connectedIds} onConnected={(provider) => setConnected((list) => list.includes(provider) ? list : [...list, provider])} />
      <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
        {onImport ? (
          <button type="button" className="text-[13px] text-muted underline underline-offset-2 hover:text-fg" onClick={onImport}>
            Import from your existing agents
          </button>
        ) : <span />}
        <Pill className="h-9 px-4" onClick={advance}>{hasConnectedAccount ? "Continue" : "Skip for now"}</Pill>
      </div>
    </>
  );
  else if (step === "permissions") body = (
    <>
      <div role="radiogroup" aria-label="Autonomy" className="space-y-2.5">
        {AUTONOMY_LEVELS.map((level) => (
          <button key={level.id} type="button" role="radio" aria-checked={autonomy === level.id} data-autonomy={level.id}
            onClick={() => setAutonomy(level.id)}
            className={clsx(
              "block w-full rounded-2xl border p-3.5 text-start transition-colors",
              autonomy === level.id ? "border-accent bg-active" : "border-line bg-card hover:border-line-strong hover:bg-hover",
            )}>
            <span className="block text-[14px] font-medium text-fg">{level.title}</span>
            <span className="mt-0.5 block text-[12.5px] leading-snug text-muted">{level.detail}</span>
          </button>
        ))}
      </div>
      <div className="flex justify-end pt-2"><Pill className="h-9 px-4" onClick={() => { onAutonomy?.(autonomy); advance(); }}>Continue</Pill></div>
    </>
  );
  else if (step === "bot") body = (
    <>
      <div className="flex flex-col items-center gap-3 py-1">
        <Avatar shape={template.shape} color={template.color} size={112} state={busy ? "spawning" : "idle"} />
        <input aria-label="Name your Bot" value={name} maxLength={60} onChange={(event) => { setName(event.target.value); setNamed(true); }}
          onKeyDown={(event) => { if (event.key === "Enter") void create(); }}
          className="w-full max-w-[280px] rounded-xl border border-line-strong bg-card px-3.5 py-2 text-center text-[16px] font-medium text-fg outline-none focus:border-accent" />
      </div>
      <div role="radiogroup" aria-label="Starter template" className="grid grid-cols-2 gap-2">
        {STARTER_TEMPLATES.map((option) => (
          <button key={option.id} type="button" role="radio" aria-checked={templateId === option.id} data-template={option.id}
            onClick={() => { setTemplateId(option.id); if (!named) setName(option.name); }}
            className={clsx(
              "rounded-2xl border p-2.5 text-start transition-colors",
              templateId === option.id ? "border-accent bg-active" : "border-line bg-card hover:border-line-strong hover:bg-hover",
            )}>
            <span className="flex items-center gap-1.5 text-[13px] font-medium text-fg">
              <span className="inline-block size-2 shrink-0 rounded-full" style={{ background: colorHex(option.color) }} aria-hidden="true" />
              <span className="truncate">{option.name}</span>
            </span>
            <span className="mt-0.5 block truncate text-[12px] text-muted">{option.label}</span>
          </button>
        ))}
      </div>
      <div className="flex items-center justify-between gap-2 pt-2">
        <Pill variant="ghost" onClick={() => finish(null)}>Not now</Pill>
        <Pill className="h-9 px-4" disabled={busy || !name.trim()} onClick={() => void create()}>{busy ? "Creating…" : "Create Bot"}</Pill>
      </div>
    </>
  );
  else body = bot && (
    <>
      <div className="flex flex-col items-center gap-3 py-1 text-center">
        <Avatar shape={template.shape} color={template.color} size={112} state="celebrate" />
        <p className="text-[15px] leading-relaxed text-fg" data-greeting>{greeting(bot.name)}</p>
      </div>
      <div className="space-y-2" aria-label="Starter prompts" role="group">
        {template.prompts.map((prompt) => (
          <button key={prompt} type="button" data-starter-prompt className="block w-full rounded-2xl border border-line bg-card p-3.5 text-start text-[13.5px] text-fg transition-colors hover:border-line-strong hover:bg-hover"
            onClick={() => { onOpenChat?.(bot, prompt); finish(bot); }}>
            {prompt}
          </button>
        ))}
      </div>
      <div className="flex justify-end pt-2"><Pill variant="soft" className="h-9 px-4" onClick={() => finish(bot)}>Done</Pill></div>
    </>
  );

  return (
    <div role="dialog" aria-modal="true" aria-label="Welcome to Threebot" data-step={step ?? "checking"} data-accent={tinted ? colorHex(template.color) : undefined} className="fixed inset-0 z-50 overflow-y-auto bg-app text-fg" style={style}>
      <div className="mx-auto flex min-h-full w-full max-w-[520px] flex-col justify-center px-4 py-10">
        <div className="flex flex-col gap-4 rounded-3xl border border-line bg-elevated p-6 shadow-[var(--shadow-pop)] sm:p-7">
          <div className="flex items-center gap-2">
            {back && <button type="button" aria-label="Back" className="grid size-8 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg" onClick={() => { setError(null); setStep(back); }}><ArrowLeft size={16} aria-hidden="true" /></button>}
            {position && (
              <div className="flex items-center gap-2.5">
                <p className="text-[12px] font-medium text-muted" data-position>Step {position.index} of {position.total}</p>
                <div className="flex items-center gap-1" aria-hidden="true">
                  {Array.from({ length: position.total }, (_, idx) => (
                    <span
                      key={idx}
                      className={clsx(
                        "h-1.5 rounded-full transition-all",
                        idx + 1 === position.index ? "w-5 bg-pill" : idx + 1 < position.index ? "w-1.5 bg-fg/40" : "w-1.5 bg-line-strong",
                      )}
                    />
                  ))}
                </div>
              </div>
            )}
            {step !== "bot" && step !== "celebrate" && (
              <button type="button" onClick={() => finish(null)} className="ml-auto text-[12.5px] font-medium text-muted hover:text-fg">
                Not now
              </button>
            )}
          </div>
          <h1 className="flex items-center gap-2 text-[22px] font-semibold tracking-tight text-fg">{step === "celebrate" && <PartyPopper size={22} aria-hidden="true" />}{step ? WIZARD_STEP_TITLES[step] : "Welcome"}</h1>
          {body}
          {error && <p className="text-[13px] text-danger" role="alert">{error}</p>}
        </div>
      </div>
    </div>
  );
}
