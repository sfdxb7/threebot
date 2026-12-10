import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderCliAuthManager } from "./provider-cli-auth.mts";

test("parseCliOutput extracts Codex URL and code", () => {
  // Real output from: npx @openai/codex@latest login --device-auth
  // Note: ANSI escape codes removed for testing
  const output = `
Welcome to Codex [v0.175.0]
OpenAI's command-line coding agent

Follow these steps to sign in with ChatGPT using device code authorization:

1. Open this link in your browser and sign in to your account
   https://auth.openai.com/codex/device

2. Enter this one-time code (expires in 15 minutes)
   TTMN-ED84A

Continue only if you started this login in Codex.
`;
  const result = ProviderCliAuthManager.parseCliOutput("codex", output);
  assert.equal(result.url, "https://auth.openai.com/codex/device");
  assert.equal(result.code, "TTMNED84A");
});

test("parseCliOutput extracts Claude URL (OAuth flow, no separate code)", () => {
  // Real output from: npx @anthropic-ai/claude-code@latest auth login
  const output = `
Opening browser to sign in…
If the browser didn't open, visit:
https://claude.ai/oauth/authorize?z-8NZHbYcWz_XW8D3EOE7_RtWMHWsUQ-rRWuIMpz20O2U
Paste code here if prompted > 
`;
  const result = ProviderCliAuthManager.parseCliOutput("claudeAgent", output);
  assert.equal(result.url, "https://claude.ai/oauth/authorize?z-8NZHbYcWz_XW8D3EOE7_RtWMHWsUQ-rRWuIMpz20O2U");
  assert.equal(result.code, null); // OAuth flow has no separate code
});

test("parseCliOutput handles Codex format variations", () => {
  const variations = [
    "2. Enter this one-time code (expires in 15 minutes)\n   WXYZ-5678",
    "2. Enter this one-time code (valid for 10 min)\n   TEST-CODE",
  ];

  for (const text of variations) {
    const result = ProviderCliAuthManager.parseCliOutput("codex", `Visit https://example.com\n${text}`);
    assert.ok(result.url === "https://example.com", `Should extract URL from variation`);
    assert.ok(result.code && result.code.length > 0, `Should extract code from: ${text}`);
  }
});

test("parseCliOutput returns null for invalid provider", () => {
  const output = "Visit https://example.com code: ABCD-1234";
  const result = ProviderCliAuthManager.parseCliOutput("unknown", output);
  assert.equal(result.url, null);
  assert.equal(result.code, null);
});

test("parseCliOutput returns null when no match", () => {
  const output = "Some random output with no URL or code";
  const result = ProviderCliAuthManager.parseCliOutput("codex", output);
  assert.equal(result.url, null);
  assert.equal(result.code, null);
});

test("parseCliOutput normalizes code format", () => {
  const output = `
Visit https://example.com
2. Enter this one-time code (expires in 15 minutes)
   ABCD-1234
`;
  const result = ProviderCliAuthManager.parseCliOutput("codex", output);
  assert.equal(result.code, "ABCD1234", "Should normalize ABCD-1234 to ABCD1234");
});
