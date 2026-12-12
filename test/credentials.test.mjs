// Credentials file: the preferred, out-of-repo way to provide Slack tokens.
// Must be a user-only 0600 regular file; anything looser is refused (fail
// closed) and its contents are never logged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCredentialsFile, credentialsPath } from "../src/config.mjs";

function withTempFile(contents, mode) {
  const dir = mkdtempSync(join(tmpdir(), "aoech-cred-"));
  const path = join(dir, "slack.json");
  writeFileSync(path, contents);
  chmodSync(path, mode);
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("reads bot_token and app_token from a 0600 file", () => {
  const { path, cleanup } = withTempFile(JSON.stringify({ bot_token: "xoxb-a", app_token: "xapp-b" }), 0o600);
  try {
    assert.deepEqual(readCredentialsFile(path), { botToken: "xoxb-a", appToken: "xapp-b" });
  } finally {
    cleanup();
  }
});

test("refuses a world- or group-readable file (fail closed)", () => {
  for (const mode of [0o644, 0o640, 0o604, 0o666]) {
    const { path, cleanup } = withTempFile(JSON.stringify({ bot_token: "x", app_token: "y" }), mode);
    try {
      assert.deepEqual(readCredentialsFile(path), { botToken: "", appToken: "" }, `mode ${mode.toString(8)}`);
    } finally {
      cleanup();
    }
  }
});

test("returns empty tokens for a missing file", () => {
  assert.deepEqual(readCredentialsFile(join(tmpdir(), "definitely-missing-aoech.json")), {
    botToken: "",
    appToken: "",
  });
});

test("returns empty tokens for malformed JSON, without logging contents", () => {
  const { path, cleanup } = withTempFile("not json {", 0o600);
  const logs = [];
  try {
    assert.deepEqual(readCredentialsFile(path, { log: (m) => logs.push(m) }), { botToken: "", appToken: "" });
    assert.ok(logs.every((l) => !l.includes("not json")), "must not log file contents");
  } finally {
    cleanup();
  }
});

test("missing keys yield empty strings, not undefined", () => {
  const { path, cleanup } = withTempFile(JSON.stringify({ bot_token: "only-bot" }), 0o600);
  try {
    assert.deepEqual(readCredentialsFile(path), { botToken: "only-bot", appToken: "" });
  } finally {
    cleanup();
  }
});

test("default path honours AOE_CHANNELS_CREDENTIALS and XDG_CONFIG_HOME", () => {
  assert.equal(credentialsPath({ AOE_CHANNELS_CREDENTIALS: "/custom/slack.json" }), "/custom/slack.json");
  assert.equal(credentialsPath({ XDG_CONFIG_HOME: "/xdg" }), "/xdg/aoe-channels/slack.json");
  assert.match(credentialsPath({}), /\/\.config\/aoe-channels\/slack\.json$/);
});
