// Adaptive global delivery (dashboard_activity_window_seconds > 0) with a fake
// clock and timers, a temp desktop state file, a temp SQLite event database,
// a fake native reader and the fake Slack from the harness. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeHarness, delay } from "./harness.mjs";
import { eventsDbPath } from "../src/dashboard.mjs";
import { classify, blockingDueAt, readDesktopState } from "../src/adaptive.mjs";
import { asOrigin } from "../src/config.mjs";

const T0 = 1_700_000_000_000;
const BASE = {
  team_id: "T_TEST",
  channel_id: "C_TEST",
  allowed_user_ids: ["Ualice"],
  question_ttl_minutes: 1440,
  max_active_questions: 50,
  dashboard_wait_seconds: 120,
};
const ADAPTIVE = { ...BASE, dashboard_activity_window_seconds: 1800, dashboard_url: "https://dash.example" };
const SESSIONS = [
  { id: "s1-aaaa", title: "Charts", tool: "codex" },
  { id: "s2-bbbb", title: "Other", tool: "kiro" },
];

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), "aoe-ch-adapt-"));
  const env = { XDG_CONFIG_HOME: dir };
  const dbPath = eventsDbPath(env);
  mkdirSync(join(dir, "agent-of-empires"), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE acp_events (session_id TEXT, seq INTEGER, discriminant TEXT, created_at TEXT, event_json TEXT)");
  db.close();
  let seq = 0;
  const prompt = (sessionId) => {
    const d = new DatabaseSync(dbPath);
    d.prepare("INSERT INTO acp_events VALUES (?, ?, ?, ?, ?)").run(
      sessionId,
      ++seq,
      "UserPromptSent",
      "x",
      JSON.stringify({ UserPromptSent: { text: "t", origin: "dashboard" } }),
    );
    d.close();
  };
  const statePath = join(dir, "channels.json");
  return { dir, env, dbPath, statePath, prompt, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function fakeTime() {
  const clock = { t: T0 };
  const armed = new Map();
  let n = 0;
  return {
    clock,
    now: () => clock.t,
    timers: {
      setTimeout: (fn, ms) => {
        armed.set(++n, { fn, at: clock.t + ms });
        return n;
      },
      clearTimeout: (id) => armed.delete(id),
    },
    async fire() {
      for (const [id, tm] of [...armed]) {
        if (tm.at <= clock.t) {
          armed.delete(id);
          tm.fn();
        }
      }
      await delay(120);
    },
  };
}

async function setup({ settings = ADAPTIVE, desk, native, storage } = {}) {
  const e = makeEnv();
  const time = fakeTime();
  const nat = native ?? { webAt: 0, pending: [], calls: 0 };
  const readNative = async (path, ids, nowMs) => {
    nat.calls++;
    assert.equal(path, e.dbPath);
    assert.equal(nowMs, time.now());
    return { webAt: nat.webAt, pending: nat.pending.filter((p) => ids.includes(p.sessionId)) };
  };
  // The desktop rewrites the file every few seconds; tests set it before each step.
  const writeDesk = (d) => {
    if (d === null) return rmSync(e.statePath, { force: true });
    writeFileSync(e.statePath + ".tmp", JSON.stringify({ updatedAt: time.now(), ...d }));
    renameSync(e.statePath + ".tmp", e.statePath);
  };
  let current = desk ?? null;
  const setDesk = (d) => {
    current = d;
    writeDesk(d);
  };
  setDesk(current);
  const h = makeHarness({
    settings,
    sessions: SESSIONS,
    env: e.env,
    now: time.now,
    timers: time.timers,
    presencePath: e.statePath,
    readNative,
    storage,
  });
  await h.worker.ready;
  await h.worker.resumed;
  const ws = await h.waitForSocket();
  ws.deliver({ type: "hello" });
  await time.fire();
  /** Move the clock, refresh the desktop heartbeat, run due timers. */
  const step = async (ms) => {
    time.clock.t += ms;
    if (current) writeDesk(current);
    await time.fire();
  };
  const stop = () => {
    h.stop();
    e.cleanup();
  };
  return { h, ws, e, time, nat, setDesk, step, stop };
}

const ask = (h, session, question, blocking) =>
  h.host.request("mcp.tools.call", {
    server: "channels",
    session_id: session,
    name: "ask",
    arguments: blocking === undefined ? { question } : { question, blocking },
  });
const idOf = (res) => res.content[0].text.match(/question_id=(q_[0-9a-f]+)/)[1];

let evn = 0;
function slackMsg(ws, { user = "Ualice", channel = "C_TEST", tsMs, thread_ts, extra = {} }) {
  const id = `ev${++evn}`;
  ws.deliver({
    type: "events_api",
    envelope_id: `env-${id}`,
    payload: {
      team_id: "T_TEST",
      event_id: id,
      event: { type: "message", channel, user, text: "hello all", ts: (tsMs / 1000).toFixed(6), thread_ts, ...extra },
    },
  });
}

const AUTO_ON = (webAt) => ({ mode: "auto", online: true, webAt });

test("classify and blocking due times", () => {
  const w = { webWindowMs: 1_800_000, slackWindowMs: 300_000 };
  const now = T0;
  assert.equal(classify({ ...w, now, desk: null }), "wait");
  assert.equal(classify({ ...w, now, desk: null, nativeWebAt: now }), "wait"); // unknown desk: v0.2
  assert.equal(classify({ ...w, now, desk: { mode: "leaving", online: true, webAt: now } }), "immediate");
  assert.equal(classify({ ...w, now, desk: { mode: "auto", online: false, webAt: now } }), "immediate");
  assert.equal(classify({ ...w, now, desk: AUTO_ON(now - 1000) }), "strong");
  assert.equal(classify({ ...w, now, desk: AUTO_ON(0), nativeWebAt: now - 1000 }), "strong");
  assert.equal(classify({ ...w, now, desk: AUTO_ON(now - 1_900_000) }), "wait");
  assert.equal(classify({ ...w, now, desk: AUTO_ON(now - 2000), slackAt: now - 1000 }), "immediate");
  assert.equal(classify({ ...w, now, desk: AUTO_ON(now - 1000), slackAt: now - 2000 }), "strong");
  assert.equal(classify({ ...w, now, desk: null, slackAt: now - 1000 }), "immediate");
  assert.equal(classify({ ...w, now, desk: AUTO_ON(0), slackAt: now - 400_000 }), "wait");
  const b = { createdAt: 0, waitMs: 120_000, blockMs: 900_000 };
  assert.equal(blockingDueAt({ ...b, policy: "wait", strongAtCreation: true }), 900_000);
  assert.equal(blockingDueAt({ ...b, policy: "wait", strongAtCreation: false }), 120_000);
  assert.equal(blockingDueAt({ ...b, policy: "strong", strongAtCreation: false }), 900_000);
  assert.equal(blockingDueAt({ ...b, policy: "immediate", strongAtCreation: true }), -Infinity);
  assert.equal(asOrigin("https://remotedev.ws"), "https://remotedev.ws");
  assert.equal(asOrigin("https://remotedev.ws/"), "https://remotedev.ws");
  for (const bad of ["http://x.ws", "https://x.ws/a", "https://u:p@x.ws", "https://x.ws?q", "javascript:1", 5]) {
    assert.equal(asOrigin(bad), "");
  }
});

test("desktop state: stale, malformed or unknown is null", async () => {
  const e = makeEnv();
  try {
    assert.equal(await readDesktopState(e.statePath, T0), null);
    writeFileSync(e.statePath, JSON.stringify({ mode: "auto", online: true, webAt: T0, updatedAt: T0 - 36_000 }));
    assert.equal(await readDesktopState(e.statePath, T0), null);
    writeFileSync(e.statePath, JSON.stringify({ mode: "away", online: true, webAt: T0, updatedAt: T0 }));
    assert.equal(await readDesktopState(e.statePath, T0), null);
    writeFileSync(e.statePath, "{oops");
    assert.equal(await readDesktopState(e.statePath, T0), null);
    writeFileSync(e.statePath, JSON.stringify({ mode: "leaving", online: false, webAt: 5, updatedAt: T0 - 1000 }));
    assert.deepEqual(await readDesktopState(e.statePath, T0), { mode: "leaving", online: false, webAt: 5 });
  } finally {
    e.cleanup();
  }
});

test("disabled (window 0) keeps v0.2: no blocking arg, no state or native reads", async () => {
  const s = await setup({ settings: BASE, desk: { mode: "leaving", online: false, webAt: 0 } });
  try {
    const list = await s.h.host.request("mcp.tools.list", {});
    assert.equal(list.tools[0].inputSchema.properties.blocking, undefined);
    const res = await ask(s.h, "s1-aaaa", "Q?");
    assert.match(res.content[0].text, /within 120 seconds/); // v0.2 text despite "leaving"
    await s.step(119_000);
    assert.equal(s.h.posted.length, 0);
    await s.step(2000);
    assert.equal(s.h.posted.length, 1);
    assert.equal(s.nat.calls, 0);
  } finally {
    s.stop();
  }
});

test("leaving posts new questions now and flushes held ones, skipping answered", async () => {
  const s = await setup({ desk: AUTO_ON(T0) });
  try {
    const list = await s.h.host.request("mcp.tools.list", {});
    assert.equal(list.tools[0].inputSchema.properties.blocking.type, "boolean");
    assert.doesNotMatch(list.tools[0].description, /\d+ seconds/);
    const r1 = await ask(s.h, "s1-aaaa", "Ordinary?");
    assert.match(r1.content[0].text, /NOT been sent/);
    assert.doesNotMatch(r1.content[0].text, /seconds/); // no misleading timer promise
    await ask(s.h, "s2-bbbb", "Answered?");
    await s.step(600_000); // strong: silenced well past the 120 s wait
    assert.equal(s.h.posted.length, 0);
    s.e.prompt("s2-bbbb"); // s2 answered in the dashboard
    s.setDesk({ mode: "leaving", online: true, webAt: T0 });
    await s.step(5000);
    assert.equal(s.h.posted.length, 1);
    assert.match(s.h.posted[0].text, new RegExp(idOf(r1)));
    await s.step(5000);
    assert.equal(s.h.posted.length, 1); // never twice
    const r3 = await ask(s.h, "s2-bbbb", "Now?");
    assert.match(r3.content[0].text, /^Posted your question/);
    assert.equal(s.h.posted.length, 2);
  } finally {
    s.stop();
  }
});

test("offline sends at once", async () => {
  const s = await setup({ desk: { mode: "auto", online: false, webAt: T0 } });
  try {
    const r = await ask(s.h, "s1-aaaa", "Q?");
    assert.match(r.content[0].text, /^Posted your question/);
    assert.equal(s.h.posted.length, 1);
  } finally {
    s.stop();
  }
});

test("weak presence waits 120 s; a same-session dashboard answer suppresses", async () => {
  const s = await setup({ desk: AUTO_ON(T0 - 3_600_000) });
  try {
    await ask(s.h, "s1-aaaa", "A?");
    await ask(s.h, "s2-bbbb", "B?");
    await s.step(100_000);
    assert.equal(s.h.posted.length, 0);
    s.e.prompt("s1-aaaa");
    await s.step(25_000);
    assert.equal(s.h.posted.length, 1);
    assert.match(s.h.posted[0].text, /B\?/);
  } finally {
    s.stop();
  }
});

test("unknown desktop state falls back to the v0.2 wait, never earlier", async () => {
  const s = await setup({ desk: null });
  try {
    s.nat.webAt = T0; // dashboard activity alone does not silence without desktop state
    const r = await ask(s.h, "s1-aaaa", "Q?");
    assert.match(r.content[0].text, /NOT been sent/);
    await s.step(115_000);
    assert.equal(s.h.posted.length, 0);
    await s.step(6000);
    assert.equal(s.h.posted.length, 1);
  } finally {
    s.stop();
  }
});

test("default blocking timeout 1800 s: unrelated web activity does not postpone it; ordinary stays quiet until immediate", async () => {
  const s = await setup({ desk: AUTO_ON(T0) });
  try {
    await ask(s.h, "s1-aaaa", "Pick one?", true);
    await ask(s.h, "s2-bbbb", "Ordinary?");
    for (let i = 0; i < 29; i++) {
      s.setDesk(AUTO_ON(s.time.now())); // user keeps working in the web, elsewhere
      s.e.prompt("s2-bbbb-unrelated"); // other-session dashboard prompts
      await s.step(60_000);
    }
    await s.step(55_000); // 29:55
    assert.equal(s.h.posted.length, 0);
    await s.step(10_000); // 30:05: due from creation, not from last activity
    assert.equal(s.h.posted.length, 1);
    assert.match(s.h.posted[0].text, /Pick one\?/);
    await s.step(1_900_000); // web now weak: the ordinary question held under strong stays quiet
    assert.equal(s.h.posted.length, 1);
    s.setDesk({ mode: "leaving", online: true, webAt: 0 }); // explicit immediate policy flushes it
    await s.step(5000);
    assert.equal(s.h.posted.length, 2);
    assert.match(s.h.posted[1].text, /Ordinary\?/);
    await s.step(5000);
    assert.equal(s.h.posted.length, 2);
  } finally {
    s.stop();
  }
});

test("ordinary held weak, then strong, then weak again stays quiet; a same-session web answer suppresses the flush", async () => {
  const s = await setup({ desk: AUTO_ON(T0 - 3_600_000) }); // weak
  try {
    await ask(s.h, "s1-aaaa", "First?");
    await ask(s.h, "s2-bbbb", "Second?");
    await s.step(60_000);
    s.setDesk(AUTO_ON(s.time.now())); // strong before the 120 s wait ends
    await s.step(5000);
    s.setDesk(AUTO_ON(s.time.now() - 1_900_000)); // weak again
    await s.step(3_600_000);
    assert.equal(s.h.posted.length, 0); // quiet stays quiet
    s.e.prompt("s1-aaaa"); // answered in the dashboard
    s.setDesk({ mode: "auto", online: false, webAt: 0 }); // offline: immediate
    await s.step(5000);
    assert.equal(s.h.posted.length, 1);
    assert.match(s.h.posted[0].text, /Second\?/);
    assert.equal(s.h.storage.get("pending.v1") && Object.keys(s.h.storage.get("pending.v1")).length, 0);
  } finally {
    s.stop();
  }
});

test("Slack activity (top-level counts, never forwarded) makes delivery immediate for 300 s", async () => {
  const s = await setup({ desk: AUTO_ON(T0 - 60_000) });
  try {
    // Ignored: wrong user, wrong channel, bot, edit.
    slackMsg(s.ws, { user: "Umallory", tsMs: s.time.now() });
    slackMsg(s.ws, { channel: "C_OTHER", tsMs: s.time.now() });
    slackMsg(s.ws, { tsMs: s.time.now(), extra: { bot_id: "B1" } });
    slackMsg(s.ws, { tsMs: s.time.now(), extra: { subtype: "message_changed" } });
    await delay(80);
    const held = await ask(s.h, "s1-aaaa", "Held?");
    assert.match(held.content[0].text, /NOT been sent/);
    slackMsg(s.ws, { tsMs: s.time.now() }); // top-level from Alice
    await delay(150);
    assert.equal(s.h.messages.length, 0); // nothing forwarded
    assert.equal(s.h.posted.length, 1); // held question flushed promptly
    assert.equal(s.h.storage.get("activity.v1").at, s.time.now());
    const r = await ask(s.h, "s2-bbbb", "Now?");
    assert.match(r.content[0].text, /^Posted your question/);
    // A delayed (older) event does not extend the window.
    slackMsg(s.ws, { tsMs: s.time.now() - 200_000 });
    await s.step(301_000);
    const r2 = await ask(s.h, "s2-bbbb", "Later?");
    assert.match(r2.content[0].text, /NOT been sent/);
  } finally {
    s.stop();
  }
});

test("Slack activity survives restart for the same route only", async () => {
  const storage = new Map();
  storage.set("activity.v1", { team_id: "T_TEST", channel_id: "C_TEST", at: T0 - 10_000 });
  const s = await setup({ desk: AUTO_ON(T0 - 60_000), storage });
  try {
    const r = await ask(s.h, "s1-aaaa", "Q?");
    assert.match(r.content[0].text, /^Posted your question/);
  } finally {
    s.stop();
  }
  storage.set("activity.v1", { team_id: "T_TEST", channel_id: "C_OLD", at: T0 - 10_000 });
  const s2 = await setup({ desk: AUTO_ON(T0 - 60_000), storage: new Map(storage) });
  try {
    const r = await ask(s2.h, "s1-aaaa", "Q?");
    assert.match(r.content[0].text, /NOT been sent/);
  } finally {
    s2.stop();
  }
});

test("native blocked request: one plain reminder after 30 min, no text, deduped across restart", async () => {
  const native = {
    webAt: T0,
    calls: 0,
    pending: [
      { sessionId: "s1-aaaa", kind: "approval", nonce: "n1", createdAt: T0 },
      { sessionId: "s2-bbbb", kind: "question", nonce: "old", createdAt: T0 - 5 * 3_600_000 }, // ancient
      { sessionId: "s-gone", kind: "question", nonce: "n3", createdAt: T0 }, // not live
    ],
  };
  const storage = new Map();
  const s = await setup({ desk: AUTO_ON(T0), native, storage });
  try {
    native.webAt = 0;
    s.setDesk(AUTO_ON(T0 - 1_799_000)); // turns weak soon; must not shorten 30 min
    await s.step(1_500_000);
    assert.equal(s.h.posted.length, 0);
    await s.step(305_000);
    assert.equal(s.h.posted.length, 1);
    const p = s.h.posted[0];
    assert.equal(p.thread_ts, undefined);
    assert.match(p.text, /Charts/);
    assert.match(p.text, /30 min for an approval/);
    assert.match(p.text, /<https:\/\/dash\.example\/desktop#\/session\/s1-aaaa\|/);
    assert.match(p.text, /dashboard only/);
    await s.step(5000);
    assert.equal(s.h.posted.length, 1);
    // A thread reply to the reminder is not routed to any session.
    s.ws.deliver({
      type: "events_api",
      envelope_id: "env-r",
      payload: {
        team_id: "T_TEST",
        event_id: "er",
        event: { type: "message", channel: "C_TEST", user: "Ualice", text: "ok", ts: "1.1", thread_ts: p.ts },
      },
    });
    await delay(80);
    assert.equal(s.h.messages.length, 0);
  } finally {
    s.stop();
  }
  const s2 = await setup({ desk: { mode: "leaving", online: true, webAt: 0 }, native, storage });
  try {
    s2.time.clock.t = T0 + 1_820_000;
    await s2.step(5000);
    assert.equal(s2.h.posted.length, 0); // already reminded before the restart
  } finally {
    s2.stop();
  }
});

test("native request resolved before the 30 min deadline sends no reminder", async () => {
  const native = { webAt: T0, calls: 0, pending: [{ sessionId: "s1-aaaa", kind: "approval", nonce: "r1", createdAt: T0 }] };
  const s = await setup({ desk: AUTO_ON(T0), native });
  try {
    await s.step(1_200_000);
    native.pending = []; // approved in the dashboard
    await s.step(1_200_000);
    assert.equal(s.h.posted.length, 0);
  } finally {
    s.stop();
  }
});

test("native request: leaving sends the reminder at once; weak uses the normal wait", async () => {
  const native = { webAt: 0, calls: 0, pending: [{ sessionId: "s1-aaaa", kind: "question", nonce: "a", createdAt: T0 }] };
  const s = await setup({ desk: AUTO_ON(T0 - 3_600_000), native });
  try {
    await s.step(100_000);
    assert.equal(s.h.posted.length, 0);
    await s.step(25_000);
    assert.equal(s.h.posted.length, 1);
    assert.match(s.h.posted[0].text, /2 min for an answer/);
    native.pending.push({ sessionId: "s2-bbbb", kind: "approval", nonce: "b", createdAt: s.time.now() });
    s.setDesk({ mode: "leaving", online: true, webAt: 0 });
    await s.step(5000);
    assert.equal(s.h.posted.length, 2);
  } finally {
    s.stop();
  }
});

test("hot reload: enabling and disabling adaptive switches held-question handling", async () => {
  const s = await setup({ settings: BASE, desk: AUTO_ON(T0) });
  try {
    await ask(s.h, "s1-aaaa", "Q?"); // v0.2 hold with a 120 s timer
    await s.h.reconfigure({ dashboard_activity_window_seconds: 1800 });
    await s.step(200_000); // strong: v0.2 timer cancelled, silenced
    assert.equal(s.h.posted.length, 0);
    await s.h.reconfigure({ dashboard_activity_window_seconds: 0 });
    await s.step(1000); // v0.2 timer re-armed at the original (past) deadline
    assert.equal(s.h.posted.length, 1);
    const calls = s.nat.calls;
    await s.step(60_000);
    assert.equal(s.nat.calls, calls); // poll stopped
  } finally {
    s.stop();
  }
});

test("restart: a held question is re-evaluated by the poll and posted once", async () => {
  const storage = new Map();
  const s = await setup({ desk: AUTO_ON(T0), storage });
  let id;
  try {
    id = idOf(await ask(s.h, "s1-aaaa", "Survive?"));
    await s.step(5000);
    assert.equal(s.h.posted.length, 0);
  } finally {
    s.stop();
  }
  assert.ok(storage.get("pending.v1")[id]);
  const s2 = await setup({ desk: { mode: "leaving", online: true, webAt: T0 }, storage });
  try {
    await s2.step(5000);
    await s2.step(5000);
    assert.equal(s2.h.posted.length, 1);
    assert.match(s2.h.posted[0].text, new RegExp(id));
    assert.deepEqual(storage.get("pending.v1"), {});
  } finally {
    s2.stop();
  }
});
