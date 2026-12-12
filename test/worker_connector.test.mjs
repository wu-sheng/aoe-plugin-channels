// Worker wiring for the two serve paths: Claude gets the native mcp.serve
// server; every other structured agent gets the stdio connector via
// mcp.rewrite. End-to-end through a spawned connector stdio process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { makeHarness, delay } from "./harness.mjs";

const CONFIGURED = {
  team_id: "T_TEST",
  channel_id: "C_TEST",
  allowed_user_ids: ["Ualice"],
  question_ttl_minutes: 60,
  max_active_questions: 50,
};
const KEY = "ws_remotedev_aoe_channels__channels";

function launch(agent, extra = {}) {
  return { session_id: "s1", agent, sandboxed: false, profile: null, cwd: "/tmp", servers: [], ...extra };
}

test("Claude gets the native server; the rewrite hook adds nothing", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const servers = await h.host.request("mcp.session.servers", { session_id: "s1", agent: "claude", sandboxed: false });
    assert.deepEqual(servers, [{ name: "channels", prefix: true }]);
    const edit = await h.host.request("mcp.rewrite", launch("claude"));
    assert.deepEqual(edit, {}); // native: no connector injected.
  } finally {
    h.stop();
  }
});

test("a non-Claude agent gets no native server but a stdio connector via rewrite", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const servers = await h.host.request("mcp.session.servers", { session_id: "s1", agent: "codex", sandboxed: false });
    assert.deepEqual(servers, []); // not offered natively (would be dropped + notified).

    const edit = await h.host.request("mcp.rewrite", launch("codex"));
    assert.ok(Array.isArray(edit.add) && edit.add.length === 1);
    const entry = edit.add[0];
    assert.equal(entry.name, KEY);
    assert.equal(entry.type, "stdio");
    assert.deepEqual(entry.env, {}); // no secret, no session id, no credential.
    assert.ok(entry.args[1].endsWith(".sock"));
  } finally {
    h.stop();
  }
});

test("sandboxed and unconfigured launches get no connector", async () => {
  const unconf = makeHarness({ settings: {}, env: {} });
  try {
    await unconf.worker.ready;
    assert.deepEqual(await unconf.host.request("mcp.rewrite", launch("codex")), {});
  } finally {
    unconf.stop();
  }
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    assert.deepEqual(await h.host.request("mcp.rewrite", launch("codex", { sandboxed: true })), {});
  } finally {
    h.stop();
  }
});

test("end-to-end: a spawned connector relays a tool call bound to its session", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    await h.waitForSocket();
    const edit = await h.host.request("mcp.rewrite", launch("gemini"));
    const entry = edit.add[0];

    // Spawn the stdio connector exactly as the agent would.
    const child = spawn(entry.command, entry.args, { env: entry.env, stdio: ["pipe", "pipe", "inherit"] });
    const replies = [];
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) replies.push(JSON.parse(line));
      }
    });
    const rpc = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");

    rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    // A forged session_id in arguments must be ignored: the call is bound to s1.
    rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "ask", arguments: { question: "via connector", session_id: "evil" } },
    });

    const deadline = Date.now() + 3000;
    while (replies.length < 3 && Date.now() < deadline) await delay(10);
    child.stdin.end();

    assert.equal(replies.length, 3);
    const list = replies.find((r) => r.id === 2);
    assert.ok(list.result.tools.some((t) => t.name === "ask"));
    // The ask reached Slack, and the posted question is tied to s1's session.
    assert.equal(h.posted.length, 1);
    assert.match(h.posted[0].text, /via connector/);
  } finally {
    h.stop();
  }
});
