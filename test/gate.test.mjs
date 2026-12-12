// Adaptive delivery sends nothing to Slack while Socket Mode is disconnected,
// and held questions survive the outage. Fake clock, fake Slack socket, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeHarness, delay } from "./harness.mjs";
import { eventsDbPath } from "../src/dashboard.mjs";

const T0 = 1_700_000_000_000;
const BASE = {
  team_id: "T_TEST",
  channel_id: "C_TEST",
  allowed_user_ids: ["Ualice"],
  question_ttl_minutes: 1440,
  max_active_questions: 50,
  dashboard_wait_seconds: 120,
};
const ADAPTIVE = { ...BASE, dashboard_activity_window_seconds: 1800 };
const SESSIONS = [{ id: "s1-aaaa", title: "Charts", tool: "codex" }];

async function setup(settings, desk) {
  const dir = mkdtempSync(join(tmpdir(), "aoe-ch-gate-"));
  const env = { XDG_CONFIG_HOME: dir };
  mkdirSync(join(dir, "agent-of-empires"), { recursive: true });
  const db = new DatabaseSync(eventsDbPath(env));
  db.exec("CREATE TABLE acp_events (session_id TEXT, seq INTEGER, discriminant TEXT, created_at TEXT, event_json TEXT)");
  db.close();
  const clock = { t: T0 };
  const armed = new Map();
  let n = 0;
  const timers = {
    setTimeout: (fn, ms) => (armed.set(++n, { fn, at: clock.t + ms }), n),
    clearTimeout: (id) => armed.delete(id),
  };
  const statePath = join(dir, "channels.json");
  let curDesk = desk;
  const writeDesk = () => writeFileSync(statePath, JSON.stringify({ updatedAt: clock.t, ...curDesk }));
  writeDesk();
  const nat = { calls: 0, pending: [] };
  const readNative = async (_p, ids) => {
    nat.calls++;
    return { webAt: 0, pending: nat.pending.filter((p) => ids.includes(p.sessionId)) };
  };
  const h = makeHarness({ settings, sessions: SESSIONS, env, now: () => clock.t, timers, presencePath: statePath, readNative });
  await h.worker.ready;
  await h.worker.resumed;
  const step = async (ms) => {
    clock.t += ms;
    writeDesk();
    for (const [id, tm] of [...armed]) if (tm.at <= clock.t) (armed.delete(id), tm.fn());
    await delay(120);
  };
  const hello = async () => {
    const ws = h.sockets[h.sockets.length - 1];
    ws.deliver({ type: "hello" });
    await step(0);
    return ws;
  };
  /** Drop the socket; the adapter reconnects after its real 1 s backoff (no hello yet). */
  const drop = async () => {
    const before = h.sockets.length;
    h.sockets[before - 1].close();
    const start = Date.now();
    while (h.sockets.length === before && Date.now() - start < 3000) await delay(20);
    await delay(20);
  };
  const setDesk = (d) => ((curDesk = d), writeDesk());
  const stop = () => (h.stop(), rmSync(dir, { recursive: true, force: true }));
  await h.waitForSocket();
  return { h, nat, step, hello, drop, setDesk, stop };
}

const call = (h, name, args) => h.host.request("mcp.tools.call", { server: "channels", session_id: "s1-aaaa", name, arguments: args });
const idOf = (res) => res.content[0].text.match(/question_id=(q_[0-9a-f]+)/)[1];
const LEAVING = { mode: "leaving", online: true, webAt: T0 };

test("adaptive: no post before hello; ask and reply return a dashboard error", async () => {
  const s = await setup(ADAPTIVE, LEAVING);
  try {
    s.nat.pending.push({ sessionId: "s1-aaaa", nonce: "n1", createdAt: T0, kind: "approval" });
    const r = await call(s.h, "ask", { question: "Which chart?" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /Slack is disconnected/);
    assert.match(r.content[0].text, /dashboard/);
    const rr = await call(s.h, "reply", { question_id: "q_0", message: "hi" });
    assert.equal(rr.isError, true);
    assert.match(rr.content[0].text, /Slack is disconnected/);
    await s.step(600_000);
    assert.equal(s.h.posted.length, 0);
    assert.equal(s.nat.calls, 0); // native reminders are not even polled
  } finally {
    s.stop();
  }
});

test("adaptive: connected posts immediately and reply works", async () => {
  const s = await setup(ADAPTIVE, LEAVING);
  try {
    await s.hello();
    const r = await call(s.h, "ask", { question: "Which chart?" });
    assert.match(r.content[0].text, /^Posted your question/);
    assert.equal(s.h.posted.length, 1);
    const rr = await call(s.h, "reply", { question_id: idOf(r), message: "Thanks" });
    assert.equal(rr.isError, undefined);
    assert.equal(s.h.posted.length, 2);
  } finally {
    s.stop();
  }
});

test("adaptive: a held question survives a disconnect and posts once after reconnect", async () => {
  const s = await setup(ADAPTIVE, { mode: "auto", online: true, webAt: T0 - 3_600_000 }); // weak: hold 120 s
  try {
    await s.hello();
    const r = await call(s.h, "ask", { question: "Held?" });
    assert.match(r.content[0].text, /NOT been sent/);
    const id = idOf(r);
    await s.drop();
    s.setDesk(LEAVING); // would post at once if connected
    await s.step(300_000);
    assert.equal(s.h.posted.length, 0);
    assert.ok(JSON.stringify(s.h.storage.get("pending.v1")).includes(id)); // still held
    await s.hello();
    await s.step(5000);
    assert.equal(s.h.posted.length, 1);
    assert.match(s.h.posted[0].text, new RegExp(id));
    await s.step(10_000);
    assert.equal(s.h.posted.length, 1);
  } finally {
    s.stop();
  }
});

test("non-adaptive v0.2 is unchanged while disconnected", async () => {
  const s = await setup(BASE, LEAVING);
  try {
    const r = await call(s.h, "ask", { question: "Legacy?" });
    assert.match(r.content[0].text, /within 120 seconds/);
    await s.step(121_000);
    assert.equal(s.h.posted.length, 1);
  } finally {
    s.stop();
  }
});
