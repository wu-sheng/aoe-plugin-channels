// Native reminders across Slack disconnects, transient read failures, storage
// failures and route changes. Fake clock and timers, fake Slack socket, fake
// native reader, host handlers overridden in place. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeHarness, delay } from "./harness.mjs";
import { eventsDbPath } from "../src/dashboard.mjs";

const T0 = 1_700_000_000_000;
const SETTINGS = {
  team_id: "T_TEST",
  channel_id: "C_TEST",
  allowed_user_ids: ["Ualice"],
  question_ttl_minutes: 1440,
  max_active_questions: 50,
  dashboard_wait_seconds: 120,
  dashboard_activity_window_seconds: 1800,
};
const SESSIONS = [
  { id: "s1-aaaa", title: "One", tool: "codex" },
  { id: "s2-bbbb", title: "Two", tool: "kiro" },
];
const LEAVING = { mode: "leaving", online: true, webAt: 0 }; // immediate: due at once

async function setup({ storage } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aoe-ch-recon-"));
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
  const writeDesk = () => writeFileSync(statePath, JSON.stringify({ updatedAt: clock.t, ...LEAVING }));
  writeDesk();
  // nat.fail(ids) may return true to simulate an unreadable event database.
  const nat = { calls: 0, pending: [], fail: () => false };
  const readNative = async (_p, ids) => {
    nat.calls++;
    if (nat.fail(ids)) return null;
    return { webAt: 0, pending: nat.pending.filter((p) => ids.includes(p.sessionId)) };
  };
  const h = makeHarness({ settings: SETTINGS, sessions: SESSIONS, env, now: () => clock.t, timers, presencePath: statePath, readNative, storage });
  await h.worker.ready;
  await h.worker.resumed;
  await h.waitForSocket();
  const step = async (ms) => {
    clock.t += ms;
    writeDesk();
    for (const [id, tm] of [...armed]) if (tm.at <= clock.t) (armed.delete(id), tm.fn());
    await delay(120);
  };
  const hello = async () => {
    h.sockets[h.sockets.length - 1].deliver({ type: "hello" });
    await delay(20);
  };
  /** Wait for the adapter's reconnect (real 1 s backoff) and say hello on the new socket. */
  const reconnect = async () => {
    const start = Date.now();
    while (h.sockets.at(-1).readyState !== 1 || h.sockets.length < 2) {
      if (Date.now() - start > 4000) throw new Error("no reconnect");
      await delay(20);
    }
    await hello();
  };
  const drop = () => h.sockets.at(-1).close(); // synchronous: connected is false at once
  // sessions.list with a hook run before answering (call index from 1).
  let listCalls = 0;
  let onList = () => {};
  h.host.onRequest("sessions.list", async () => {
    listCalls++;
    await onList(listCalls);
    return { sessions: h.state.sessions };
  });
  const hookList = (fn) => ((listCalls = 0), (onList = fn));
  const stop = () => (h.stop(), rmSync(dir, { recursive: true, force: true }));
  await hello();
  await step(0); // first tick: nothing pending yet; reminder state loaded
  return { h, nat, clock, step, drop, reconnect, hookList, stop };
}

const sentKeys = (h) => Object.keys(h.storage.get("native.v1")?.sent ?? {});
const reminders = (h, channel = "C_TEST") => h.posted.filter((p) => p.channel === channel && /hourglass/.test(p.text));

function addTwo(s) {
  s.nat.pending.push(
    { sessionId: "s1-aaaa", kind: "approval", nonce: "n1", createdAt: s.clock.t },
    { sessionId: "s2-bbbb", kind: "question", nonce: "n2", createdAt: s.clock.t + 1 },
  );
}

test("disconnect during per-item validation loses nothing; reconnect delivers each once", async () => {
  const s = await setup();
  try {
    addTwo(s);
    // Call 1 is the tick's observation, call 2 validates the first due reminder.
    s.hookList((i) => {
      if (i === 2) s.drop();
    });
    await s.step(5000);
    assert.equal(reminders(s.h).length, 0);
    assert.deepEqual(sentKeys(s.h), []); // neither was marked sent
    s.hookList(() => {});
    await s.step(5000); // still disconnected: no polling, nothing sent
    assert.equal(reminders(s.h).length, 0);
    await s.reconnect();
    await s.step(5000);
    assert.equal(reminders(s.h).length, 2);
    assert.equal(sentKeys(s.h).length, 2);
    await s.step(5000);
    await s.step(5000);
    assert.equal(reminders(s.h).length, 2); // never twice
  } finally {
    s.stop();
  }
});

test("disconnect between posts keeps the unsent reminder for after reconnect", async () => {
  const s = await setup();
  try {
    addTwo(s);
    // 1 = observe, 2 = validate first (posted), 3 = validate second: drop here.
    s.hookList((i) => {
      if (i === 3) s.drop();
    });
    await s.step(5000);
    assert.equal(reminders(s.h).length, 1);
    assert.match(reminders(s.h)[0].text, /One/);
    assert.equal(sentKeys(s.h).length, 1);
    s.hookList(() => {});
    await s.reconnect();
    await s.step(5000);
    assert.equal(reminders(s.h).length, 2);
    assert.match(reminders(s.h)[1].text, /Two/);
    await s.step(5000);
    assert.equal(reminders(s.h).length, 2);
  } finally {
    s.stop();
  }
});

test("sessions.list or native data briefly unavailable postpones, never drops", async () => {
  const s = await setup();
  try {
    addTwo(s);
    s.hookList((i) => {
      if (i === 2) throw new Error("host busy"); // first item's validation
    });
    // The second item's own validation read (observation reads both sessions at once).
    s.nat.fail = (ids) => ids.length === 1 && ids[0] === "s2-bbbb";
    await s.step(5000);
    assert.equal(reminders(s.h).length, 0);
    assert.deepEqual(sentKeys(s.h), []);
    s.hookList(() => {});
    s.nat.fail = () => false;
    await s.step(5000);
    assert.equal(reminders(s.h).length, 2);
    await s.step(5000);
    assert.equal(reminders(s.h).length, 2);
  } finally {
    s.stop();
  }
});

test("reminder storage failure fails closed, then delivers once when storage returns", async () => {
  const s = await setup();
  try {
    let failing = true;
    const store = s.h.storage;
    s.h.host.onRequest("plugin.storage.set", ({ key, value }) => {
      if (failing && key === "native.v1") throw new Error("disk full");
      store.set(key, JSON.parse(JSON.stringify(value)));
      return {};
    });
    addTwo(s);
    await s.step(5000);
    await s.step(5000);
    assert.equal(reminders(s.h).length, 0);
    failing = false;
    await s.step(5000);
    assert.equal(reminders(s.h).length, 2);
    await s.step(5000);
    assert.equal(reminders(s.h).length, 2);
    assert.equal(sentKeys(s.h).length, 2);
  } finally {
    s.stop();
  }
});

test("route change during an in-flight load: no old-route state or activity reaches the new channel", async () => {
  const storage = new Map();
  storage.set("native.v1", { team_id: "T_TEST", channel_id: "C_TEST", floor: 0, sent: {}, seen: {} });
  const s = await setup({ storage });
  try {
    // Make the next reminder-state read hang until released.
    let release;
    const gate = new Promise((r) => (release = r));
    let gated = 0;
    s.h.host.onRequest("plugin.storage.get", async ({ key }) => {
      if (key === "native.v1" && gated++ === 0) await gate;
      return { value: storage.has(key) ? storage.get(key) : null };
    });
    // Force a reload: a route change and back to the old channel starts a fresh load.
    await s.h.reconfigure({ channel_id: "C_MID" });
    await s.h.reconfigure({ channel_id: "C_TEST" });
    s.nat.pending.push({ sessionId: "s1-aaaa", kind: "approval", nonce: "old", createdAt: s.clock.t });
    await s.step(5000); // tick starts and blocks in the load of C_TEST state
    // Allowed Slack activity on C_TEST while the load is in flight.
    s.h.sockets.at(-1).deliver({
      type: "events_api",
      envelope_id: "env-a",
      payload: {
        team_id: "T_TEST",
        event_id: "ea",
        event: { type: "message", channel: "C_TEST", user: "Ualice", text: "hi", ts: (s.clock.t / 1000).toFixed(6) },
      },
    });
    await delay(40);
    await s.h.reconfigure({ channel_id: "C_NEW" });
    release();
    await delay(100);
    await s.step(5000);
    await s.step(5000);
    assert.equal(reminders(s.h, "C_NEW").length, 0); // raised before the route change: never here
    const act = storage.get("activity.v1");
    assert.ok(!act || act.channel_id !== "C_NEW", "old-route Slack activity not stored for the new route");
    const st = storage.get("native.v1");
    assert.ok(!st || st.channel_id === "C_NEW" || st.channel_id === "C_TEST");
    // A request raised under the new route is reminded there, once.
    s.nat.pending.push({ sessionId: "s2-bbbb", kind: "question", nonce: "new", createdAt: s.clock.t + 1 });
    s.clock.t += 1;
    await s.step(5000);
    await s.step(5000);
    assert.equal(reminders(s.h, "C_NEW").length, 1);
    assert.match(reminders(s.h, "C_NEW")[0].text, /Two/);
    assert.equal(storage.get("native.v1").channel_id, "C_NEW");
  } finally {
    s.stop();
  }
});
