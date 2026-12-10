import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn as realSpawn, type ChildProcess, type spawn } from "node:child_process";
import { ProviderCliAuthManager, type ProviderCliAuthSession } from "./provider-cli-auth.mts";

// The manager's own timers (5 min login timeout, cleanup) would keep the test process alive.
const realSetTimeout = globalThis.setTimeout;
mock.timers.enable({ apis: ["setTimeout"] });

const CODEX_OUTPUT = `Follow these steps to sign in with ChatGPT using device code authorization:

1. Open this link in your browser and sign in to your account
   https://auth.openai.com/codex/device

2. Enter this one-time code (expires in 15 minutes)
   ABCD-12345
`;

const CODEX_OUTPUT_ANSI = CODEX_OUTPUT
  .replace("https://auth.openai.com/codex/device", "\x1b[4;94mhttps://auth.openai.com/codex/device\x1b[0m")
  .replace("ABCD-12345", "\x1b[1mABCD-12345\x1b[0m");

const CLAUDE_OUTPUT = `Opening browser to sign in…
If the browser didn't open, visit:
https://claude.ai/oauth/authorize?code=true&client_id=REDACTED&state=REDACTED
Paste code here if prompted > `;

// Fake CLI process: stdout/stderr streams the test writes the CLI output to.
function fakeSpawn() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    killed: false,
    kill() {
      child.killed = true;
      return true;
    },
  });
  const spawnProcess = (() => child as unknown as ChildProcess) as unknown as typeof spawn;
  return { child, spawnProcess };
}

// Runs the real start() -> stdout listener -> parseOutput path with a fake CLI.
async function loginSession(provider: string, ...chunks: string[]): Promise<ProviderCliAuthSession> {
  const { child, spawnProcess } = fakeSpawn();
  const manager = new ProviderCliAuthManager(spawnProcess);
  const started = await manager.start(provider);
  for (const chunk of chunks) {
    child.stdout.write(chunk);
    await new Promise((resolve) => setImmediate(resolve));
  }
  const session = manager.get(started.id)!;
  manager.cancel(started.id);
  return session;
}

test("Codex device login exposes the verification URL and one-time code", async () => {
  const session = await loginSession("codex", CODEX_OUTPUT);
  assert.equal(session.verificationUrl, "https://auth.openai.com/codex/device");
  assert.equal(session.userCode, "ABCD-12345");
  assert.equal(session.status, "waiting");
});

test("Codex device login parses output wrapped in ANSI colour codes", async () => {
  const session = await loginSession("codex", CODEX_OUTPUT_ANSI);
  assert.equal(session.verificationUrl, "https://auth.openai.com/codex/device");
  assert.equal(session.userCode, "ABCD-12345");
});

test("Claude login exposes the OAuth URL and asks for the pasted code", async () => {
  const session = await loginSession("claudeAgent", CLAUDE_OUTPUT);
  assert.equal(session.verificationUrl, "https://claude.ai/oauth/authorize?code=true&client_id=REDACTED&state=REDACTED");
  assert.equal(session.needsCodeInput, true);
});

test("Codex device login completes a URL split across two stdout chunks", async () => {
  const split = CODEX_OUTPUT.indexOf(".com/codex/device");
  const session = await loginSession("codex", CODEX_OUTPUT.slice(0, split), CODEX_OUTPUT.slice(split));
  assert.equal(session.verificationUrl, "https://auth.openai.com/codex/device");
  assert.equal(session.userCode, "ABCD-12345");
});

// The default spawn options, with a real child: a node script plays the Claude CLI and only reports success
// once the pasted code reaches its stdin.
test("Claude login passes the pasted code to the CLI's stdin and signs in", async () => {
  const script = `
    process.stdout.write("Paste code here if prompted > ");
    process.stdin.once("data", (data) => { if (data.toString().trim() === "pasted-code") process.stdout.write("Login successful\\n"); process.exit(0); });`;
  const spawnProcess = ((_command: string, _args: string[], options: object) => realSpawn(process.execPath, ["-e", script], options)) as unknown as typeof spawn;
  const manager = new ProviderCliAuthManager(spawnProcess);
  const started = await manager.start("claudeAgent");
  const realDelay = () => new Promise((resolve) => realSetTimeout(resolve, 20));
  for (let i = 0; i < 100 && !manager.get(started.id)?.needsCodeInput; i++) await realDelay();
  assert.equal(manager.get(started.id)?.needsCodeInput, true);
  assert.equal(manager.sendCode(started.id, "pasted-code"), true);
  for (let i = 0; i < 100 && manager.get(started.id)?.status !== "signed-in"; i++) await realDelay();
  assert.equal(manager.get(started.id)?.status, "signed-in");
  manager.cancel(started.id);
});
