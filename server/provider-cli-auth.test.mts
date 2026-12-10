import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderCliAuthManager } from "./provider-cli-auth.mts";

test("parseCliOutput extracts Codex URL and code", () => {
  const output = `
To authorize this device, visit https://github.com/login/device
and enter code: ABCD-1234

Waiting for authorization...
`;
  const result = ProviderCliAuthManager.parseCliOutput("codex", output);
  assert.equal(result.url, "https://github.com/login/device");
  assert.equal(result.code, "ABCD1234");
});

test("parseCliOutput extracts Claude URL and code", () => {
  const output = `
Please visit https://console.anthropic.com/device and enter code: WXYZ-5678

Waiting for authentication...
`;
  const result = ProviderCliAuthManager.parseCliOutput("claudeAgent", output);
  assert.equal(result.url, "https://console.anthropic.com/device");
  assert.equal(result.code, "WXYZ5678");
});

test("parseCliOutput handles different formats", () => {
  const variations = [
    { text: "Visit https://example.com/auth and enter code: AAAA-BBBB", provider: "codex" },
    { text: "Go to https://example.com/device\nCode: CCCC-DDDD", provider: "codex" },
    { text: "Open https://example.com/login\nEnter EEEE-FFFF", provider: "claudeAgent" },
  ];

  for (const { text, provider } of variations) {
    const result = ProviderCliAuthManager.parseCliOutput(provider, text);
    assert.ok(result.url?.startsWith("https://"), `Should extract URL from: ${text}`);
    assert.ok(result.code && result.code.length >= 8, `Should extract code from: ${text}`);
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
  const variations = [
    "code: ABCD-1234",
    "code: ABCD 1234",
    "code: ABCD1234",
    "Enter: ABCD-1234",
  ];

  for (const text of variations) {
    const result = ProviderCliAuthManager.parseCliOutput("codex", `Visit https://example.com and ${text}`);
    assert.equal(result.code, "ABCD1234", `Should normalize: ${text}`);
  }
});
