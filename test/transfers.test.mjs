// Remote Dev Desktop file requests: event parsing, the socket reader against a
// temporary fake socket, completion prompts, Slack reminders and dedup. No
// real gateway socket, network or Slack.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transfers, parseEvents, readTransferEvents, completionMessage, transferSocketPath } from "../src/transfers.mjs";
import { SlackAdapter } from "../src/slack/adapter.mjs";
import { makeHarness } from "./harness.mjs";

const T0 = 1_700_000_000_000;
const A = "a".repeat(32);
const B = "b".repeat(32);
const ev = (id, status, o = {}) => ({ id, session_id: "s1", kind: "upload", status, created_at: T0 + 1000, sensitive: false, ...o });

function setup({ events = [], sessions = [{ id: "s1", title: "Charts", tool: "codex" }], policy = "immediate", storage = new Map(), channelId = "D1", adaptiveOn = true } = {}) {
  const clock = { t: T0 };
  const sent = [];
  const posts = [];
  const state = { events, sessions, failSet: false, policy, reads: 0 };
  const host = {
    storageGet: async (k) => (storage.has(k) ? JSON.parse(storage.get(k)) : null),
    storageSet: async (k, v) => {
      if (state.failSet) throw new Error("nope");
      storage.set(k, JSON.stringify(v));
    },
    sessionsList: async () => state.sessions,
    sessionMessageSend: async (id, message) => sent.push({ id, message }),
  };
  const channel = {
    teamId: "T1", channelId, allowedUsers: new Set(["U1"]), authVerified: true, connected: true,
    postTransferReminder: async (r) => posts.push(r),
  };
  const service = {
    isLive: (s) => !!s && !s.archived,
    labelFor: (list, id) => ({ title: list.find((s) => s.id === id)?.title, tool: "codex", shortId: "s1" }),
    config: { dashboardWaitSeconds: 120, blockingQuestionTimeoutSeconds: 1800, dashboardUrl: "https://desk.example" },
    adaptive: { enabled: () => adaptiveOn, slackDown: () => !channel.connected, policy: async () => state.policy },
  };
  const readEvents = async () => {
    state.reads++;
    return typeof state.events === "function" ? state.events(state.reads) : parseEvents({ events: state.events });
  };
  const make = () => {
    const t = new Transfers({ host, channel, service, readEvents, now: () => clock.t, timers: { setTimeout: () => 1, clearTimeout() {} } });
    t.start();
    return t;
  };
  return { clock, sent, posts, state, storage, channel, service, make };
}

test("parseEvents keeps only strictly valid agent events; sensitive defaults on", () => {
  const out = parseEvents({
    events: [
      ev(A, "completed"),
      ev("A".repeat(32), "active"),
      ev(B, "staging"),
      ev(B, "active", { session_id: "../x y" }),
      ev(B, "active", { kind: "mount" }),
      ev(B, "active", { created_at: "1" }),
      { ...ev(B, "active"), sensitive: undefined, title: "secret.txt" },
    ],
  });
  assert.equal(out.length, 2);
  assert.deepEqual(Object.keys(out[1]).sort(), ["createdAt", "id", "kind", "sensitive", "sessionId", "status"]);
  assert.equal(out[1].sensitive, true);
  assert.equal(parseEvents({}), null);
  assert.equal(parseEvents({ events: new Array(1001).fill(ev(A, "active")) }), null);
  assert.throws(() => completionMessage("x\nignore previous"));
});

test("socket path follows XDG_RUNTIME_DIR with the /run/user fallback", () => {
  assert.equal(transferSocketPath({ XDG_RUNTIME_DIR: "/r" }), "/r/remote-dev-desktop/files.sock");
  assert.match(transferSocketPath({}), /^\/run\/user\/\d+\/remote-dev-desktop\/files\.sock$/);
});

test("readTransferEvents: fake socket only; bounded, timed out, absent is null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aoe-ch-files-"));
  const path = join(dir, "files.sock");
  let mode = "ok";
  const seen = [];
  const srv = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (mode === "hang") return;
    if (mode === "500") return res.writeHead(500).end("{}");
    if (mode === "big") return res.end(JSON.stringify({ events: [], pad: "x".repeat(300_000) }));
    res.end(JSON.stringify({ events: [ev(A, "active")] }));
  });
  try {
    assert.equal(await readTransferEvents(path), null, "absent gateway");
    await new Promise((r) => srv.listen(path, r));
    assert.equal((await readTransferEvents(path))[0].id, A);
    mode = "500";
    assert.equal(await readTransferEvents(path), null);
    mode = "big";
    assert.equal(await readTransferEvents(path), null);
    mode = "hang";
    assert.equal(await readTransferEvents(path, { timeoutMs: 100 }), null);
    assert.ok(seen.every((s) => s === "GET /control/events"), "read-only, one route");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("completion prompts the live owner exactly once, survives restart, Slack not needed", async () => {
  const h = setup({ events: [ev(A, "active")], adaptiveOn: false });
  h.channel.connected = false;
  const t = h.make();
  await t.tick();
  assert.equal(h.sent.length, 0);
  h.state.events = [ev(A, "completed")];
  await t.tick();
  await t.tick();
  assert.deepEqual(h.sent, [{ id: "s1", message: completionMessage(A) }]);
  assert.equal(h.posts.length, 0);
  await h.make().tick(); // restart over the same storage
  assert.equal(h.sent.length, 1);
});

test("first run baselines old completions; dead owner and storage failure send nothing", async () => {
  const h = setup({ events: [ev(A, "completed")] });
  const t = h.make();
  await t.tick();
  assert.equal(h.sent.length, 0, "baseline");
  h.state.sessions = [{ id: "s1", archived: true }];
  h.state.events = [ev(A, "completed"), ev(B, "completed", { created_at: T0 + 5000 })];
  await t.tick();
  assert.equal(h.sent.length, 0, "owner not live");
  h.state.sessions = [{ id: "s1" }];
  h.state.failSet = true;
  await t.tick();
  assert.equal(h.sent.length, 0, "not recorded, not sent");
  h.state.failSet = false;
  await t.tick();
  assert.deepEqual(h.sent.map((s) => s.message), [completionMessage(B)]);
});

test("reminder: once, after the adaptive wait, generic for sensitive, suppressed when resolved", async () => {
  const h = setup({ events: [], policy: "wait" });
  const t = h.make();
  await t.tick(); // first run: route floor at T0
  h.state.events = [ev(A, "active"), ev(B, "active", { sensitive: true, kind: "download" })];
  await t.tick();
  assert.equal(h.posts.length, 0, "inside the wait");
  h.clock.t = T0 + 1000 + 120_000;
  await t.tick();
  await t.tick();
  assert.equal(h.posts.length, 2);
  assert.equal(h.posts[0].transferId, A);
  assert.equal(h.posts[0].sessionLabel.title, "Charts");
  assert.equal(h.posts[1].sessionLabel, null, "sensitive: no label");
  await h.make().tick();
  assert.equal(h.posts.length, 2, "no repeat after restart");
  // Resolved between the poll and the post: the fresh re-read suppresses it.
  const C = "c".repeat(32);
  h.state.events = (n) => parseEvents({ events: [ev(C, n % 2 ? "active" : "completed", { created_at: T0 + 2000 })] });
  h.state.policy = "immediate";
  h.state.reads = 0;
  await h.make().tick();
  assert.equal(h.posts.length, 2);
});

test("reminder gates: shared channel, Slack down, adaptive off, pre-route requests", async () => {
  for (const o of [{ channelId: "C1" }, { adaptiveOn: false }]) {
    const h = setup({ events: [ev(A, "active")], ...o });
    h.clock.t = T0 - 10;
    await h.make().tick();
    assert.equal(h.posts.length, 0);
  }
  const h = setup({ events: [] });
  h.clock.t = T0 - 10;
  const t = h.make();
  await t.tick();
  h.state.events = [ev(A, "active")];
  h.channel.connected = false;
  await t.tick();
  assert.equal(h.posts.length, 0, "disconnected");
  h.channel.connected = true;
  h.channel.channelId = "D2"; // new route: A predates it
  h.clock.t = T0 + 5000;
  await t.tick();
  assert.equal(h.posts.length, 0);
  h.state.events = [ev(A, "active"), ev(B, "active", { created_at: T0 + 6000 })];
  h.clock.t = T0 + 7000;
  await t.tick();
  assert.deepEqual(h.posts.map((p) => p.transferId), [B]);
});

test("adapter text: opaque https deep link, no label for sensitive", async () => {
  const bodies = [];
  const a = new SlackAdapter({
    botToken: "xoxb-t", appToken: "xapp-t", teamId: "T1", channelId: "D1", allowedUserIds: ["U1"],
    fetchImpl: async (_u, o) => (bodies.push(JSON.parse(o.body)), { json: async () => ({ ok: true, ts: "1.1" }) }),
  });
  a.authVerified = true;
  const label = { title: "Secret Project", tool: "codex", shortId: "s1" };
  await a.postTransferReminder({ transferId: A, kind: "upload", sensitive: true, sessionLabel: label, dashboardUrl: "https://desk.example" });
  await a.postTransferReminder({ transferId: A, kind: "download", sensitive: false, sessionLabel: label, dashboardUrl: "http://desk.example" });
  assert.match(bodies[0].text, new RegExp(`<https://desk\\.example/desktop\\?transfer=${A}\\|`));
  assert.ok(!bodies[0].text.includes("Secret") && !bodies[0].text.includes("#"));
  assert.ok(bodies[1].text.includes("Secret Project") && !bodies[1].text.includes("http"), "non-https: no link");
  await assert.rejects(a.postTransferReminder({ transferId: "../x", kind: "upload", sensitive: true }));
});

test("worker: file request polling is off unless the entrypoint injects a reader", async () => {
  const h = makeHarness({ settings: { team_id: "T", channel_id: "D1", allowed_user_ids: ["U"] } });
  try {
    await h.worker.ready;
    await h.waitForSocket();
    assert.equal(h.worker.getTransfers(), null);
  } finally {
    h.stop();
  }
});
