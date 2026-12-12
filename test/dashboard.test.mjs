// Dashboard-first wait (dashboard_wait_seconds > 0): hold the Slack post, and
// suppress it if a real dashboard prompt reaches the same session before the
// deadline. Uses a temporary SQLite event database, a mocked clock and
// manually fired timers; no network, no live AoE.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeHarness, delay } from "./harness.mjs";
import { DashboardEvents, eventsDbPath } from "../src/dashboard.mjs";

const BASE = {
  team_id: "T_TEST",
  channel_id: "C_TEST",
  allowed_user_ids: ["Ualice"],
  question_ttl_minutes: 60,
  max_active_questions: 50,
};
const WAIT = { ...BASE, dashboard_wait_seconds: 120 };
const SESSIONS = [
  { id: "s1-aaaa", title: "Charts", tool: "codex" },
  { id: "s2-bbbb", title: "Other", tool: "kiro" },
];

/** A temp XDG_CONFIG_HOME with an AoE 1.28-shaped acp_events table. */
function makeDb({ create = true } = {}) {
  const xdg = mkdtempSync(join(tmpdir(), "aoe-ch-db-"));
  const env = { XDG_CONFIG_HOME: xdg };
  const path = eventsDbPath(env);
  let seq = 0;
  const open = () => new DatabaseSync(path);
  if (create) {
    mkdirSync(join(xdg, "agent-of-empires"), { recursive: true });
    const db = open();
    db.exec(
      "CREATE TABLE acp_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, discriminant TEXT NOT NULL, created_at TEXT NOT NULL, event_json TEXT NOT NULL)",
    );
    db.close();
  }
  const insert = (sessionId, discriminant, payload) => {
    const db = open();
    db.prepare("INSERT INTO acp_events VALUES (?, ?, ?, ?, ?)").run(
      sessionId,
      ++seq,
      discriminant,
      new Date().toISOString(),
      JSON.stringify({ [discriminant]: payload }),
    );
    db.close();
  };
  return {
    env,
    path,
    prompt: (sessionId, extra = {}) =>
      insert(sessionId, "UserPromptSent", { text: "secret prompt text", origin: "dashboard", ...extra }),
    agent: (sessionId) => insert(sessionId, "AgentMessageChunk", { text: "hi" }),
    cleanup: () => rmSync(xdg, { recursive: true, force: true }),
  };
}

/** Manual timers + clock. fire() runs every armed timer whose time has come. */
function fakeTime(start = 1_700_000_000_000) {
  const clock = { t: start };
  const armed = new Map();
  let n = 0;
  const timers = {
    setTimeout: (fn, ms) => {
      const id = ++n;
      armed.set(id, { fn, at: clock.t + ms });
      return id;
    },
    clearTimeout: (id) => armed.delete(id),
  };
  return {
    now: () => clock.t,
    timers,
    armed,
    advance: async (ms) => {
      clock.t += ms;
      for (const [id, tm] of [...armed]) {
        if (tm.at <= clock.t) {
          armed.delete(id);
          tm.fn();
        }
      }
      await delay(40);
    },
  };
}

async function setup({ settings = WAIT, db, time, storage, sessions = SESSIONS } = {}) {
  db ??= makeDb();
  time ??= fakeTime();
  const h = makeHarness({ settings, sessions, env: db.env, now: time.now, timers: time.timers, storage });
  await h.worker.ready;
  await h.worker.resumed;
  const ws = await h.waitForSocket();
  ws.deliver({ type: "hello" });
  return { h, ws, db, time };
}

const ask = (h, session, question) =>
  h.host.request("mcp.tools.call", { server: "channels", session_id: session, name: "ask", arguments: { question } });
const replyTool = (h, session, question_id, message) =>
  h.host.request("mcp.tools.call", { server: "channels", session_id: session, name: "reply", arguments: { question_id, message } });
const idOf = (res) => res.content[0].text.match(/question_id=(q_[0-9a-f]+)/)[1];

function slackReply(ws, thread_ts, eventId, text) {
  ws.deliver({
    type: "events_api",
    envelope_id: `env-${eventId}`,
    payload: {
      team_id: "T_TEST",
      event_id: eventId,
      event: { type: "message", channel: "C_TEST", user: "Ualice", text, ts: `${eventId}.0`, thread_ts },
    },
  });
}

test("default 0 keeps the v0.1 immediate Slack ask and never touches the event database", async () => {
  const db = makeDb({ create: false });
  const { h } = await setup({ settings: BASE, db });
  try {
    const list = await h.host.request("mcp.tools.list", {});
    assert.doesNotMatch(list.tools[0].description, /visible chat/);
    const res = await ask(h, "s1-aaaa", "Now?");
    assert.match(res.content[0].text, /^Posted your question/);
    assert.equal(h.posted.length, 1);
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("holds the Slack post, tells the agent to show the question, and suppresses on a dashboard prompt", async () => {
  const { h, db, time } = await setup();
  try {
    db.prompt("s1-aaaa"); // the prompt that started this turn: older than the baseline
    const list = await h.host.request("mcp.tools.list", {});
    assert.match(list.tools[0].description, /Call this tool first; its result tells you what to show/);
    assert.doesNotMatch(list.tools[0].description, /visible chat response first/);

    const res = await ask(h, "s1-aaaa", "Which chart first?");
    const text = res.content[0].text;
    assert.match(text, /NOT been sent to Slack/);
    assert.match(text, /show the user this exact question once in your normal visible chat/);
    assert.equal(text.split("Which chart first?").length - 1, 1); // shown once, never twice
    assert.match(text, /END YOUR TURN/);
    assert.equal(h.posted.length, 0);
    const stored = JSON.stringify(h.storage.get("pending.v1"));
    assert.doesNotMatch(stored, /secret prompt text/); // only seq metadata is persisted

    db.agent("s1-aaaa");
    db.prompt("s1-aaaa"); // the human answers in the dashboard
    await time.advance(120_000);
    assert.equal(h.posted.length, 0);
    assert.deepEqual(h.storage.get("pending.v1"), {});
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("no dashboard answer: posts ONE Slack question with the same id, then normal thread behavior", async () => {
  const { h, ws, db, time } = await setup();
  try {
    const qid = idOf(await ask(h, "s1-aaaa", "Ship it?"));
    await time.advance(119_000);
    assert.equal(h.posted.length, 0);
    assert.equal((await replyTool(h, "s1-aaaa", qid, "x")).isError, true); // no thread yet
    await time.advance(1_000);
    assert.equal(h.posted.length, 1);
    assert.match(h.posted[0].text, new RegExp(`ref: \`${qid}\``));
    assert.match(h.posted[0].text, /Charts/);
    assert.match(h.posted[0].text, /codex/);

    slackReply(ws, h.posted[0].ts, "e1", "yes ship");
    await delay(30);
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].session_id, "s1-aaaa");
    assert.match(h.messages[0].message, new RegExp(qid));

    const r = await replyTool(h, "s1-aaaa", qid, "done");
    assert.equal(r.isError, undefined);
    assert.equal(h.posted[1].thread_ts, h.posted[0].ts);

    await time.advance(600_000);
    assert.equal(h.posted.length, 2); // never re-posted
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("only a real dashboard prompt in the SAME session after the ask suppresses", async () => {
  const { h, db, time } = await setup();
  try {
    db.prompt("s1-aaaa"); // older than the ask
    const a = idOf(await ask(h, "s1-aaaa", "A?"));
    const b = idOf(await ask(h, "s2-bbbb", "B?"));
    db.prompt("s2-bbbb"); // other session answers: suppresses only B
    db.prompt("s1-aaaa", { origin: "slack" });
    db.prompt("s1-aaaa", { synthesized: true });
    db.prompt("s1-aaaa", { origin_session: "s2-bbbb" });
    db.prompt("s1-aaaa", { origin_plugin: "x.y" });
    db.agent("s1-aaaa");
    await time.advance(120_000);
    assert.equal(h.posted.length, 1);
    assert.match(h.posted[0].text, new RegExp(a));
    assert.doesNotMatch(h.posted[0].text, new RegExp(b));
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("one pending ask per session: a retry keeps the id, a new question replaces it", async () => {
  const { h, db, time } = await setup();
  try {
    const first = idOf(await ask(h, "s1-aaaa", "Q1"));
    assert.equal(idOf(await ask(h, "s1-aaaa", "Q1")), first); // retried call
    assert.equal(time.armed.size, 1);
    const res = await ask(h, "s1-aaaa", "Q2");
    const second = idOf(res);
    assert.notEqual(second, first);
    assert.match(res.content[0].text, new RegExp(`earlier question ${first} was withdrawn`));
    assert.equal(time.armed.size, 1);
    assert.deepEqual(Object.keys(h.storage.get("pending.v1")), [second]);
    await time.advance(120_000);
    assert.equal(h.posted.length, 1);
    assert.match(h.posted[0].text, /Q2/);
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("pending state survives a restart and posts exactly once", async () => {
  const db = makeDb();
  const time = fakeTime();
  const storage = new Map();
  const first = await setup({ db, time, storage });
  const qid = idOf(await ask(first.h, "s1-aaaa", "Persisted?"));
  first.h.stop();

  time.armed.clear(); // the old process's timers die with it
  await time.advance(200_000); // past the deadline while down
  const second = await setup({ db, time, storage });
  try {
    await time.advance(0);
    assert.equal(second.h.posted.length, 1);
    assert.match(second.h.posted[0].text, new RegExp(qid));
    // A settings reload re-runs config but must not re-arm or re-post.
    await second.h.reconfigure({ question_ttl_minutes: 61 });
    await time.advance(200_000);
    assert.equal(second.h.posted.length, 1);
  } finally {
    second.h.stop();
  }
  const third = await setup({ db, time, storage });
  try {
    await time.advance(200_000);
    assert.equal(third.h.posted.length, 0);
  } finally {
    third.h.stop();
    db.cleanup();
  }
});

test("a restart after a dashboard answer still suppresses", async () => {
  const db = makeDb();
  const time = fakeTime();
  const storage = new Map();
  const first = await setup({ db, time, storage });
  await ask(first.h, "s1-aaaa", "Q");
  first.h.stop();
  time.armed.clear();
  db.prompt("s1-aaaa");
  const second = await setup({ db, time, storage });
  try {
    await time.advance(120_000);
    assert.equal(second.h.posted.length, 0);
  } finally {
    second.h.stop();
    db.cleanup();
  }
});

test("an interrupted post is not repeated after restart; the session is told", async () => {
  const db = makeDb();
  const time = fakeTime();
  const storage = new Map([
    [
      "pending.v1",
      {
        q_000000000001: {
          session_id: "s1-aaaa", team_id: "T_TEST", channel_id: "C_TEST", question: "Q",
          created_at: time.now(), deadline: time.now(), baseline: 0, attempts: 1, posting_at: time.now(),
        },
      },
    ],
  ]);
  const { h } = await setup({ db, time, storage });
  try {
    await time.advance(200_000);
    assert.equal(h.posted.length, 0);
    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].message, /may not have reached Slack/);
    assert.deepEqual(h.storage.get("pending.v1"), {});
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("archive, trash and delete cancel the held question", async () => {
  for (const kind of ["archived", "trashed", "deleted"]) {
    const { h, db, time } = await setup();
    try {
      await ask(h, "s1-aaaa", "Q");
      h.host.notify("session.lifecycle.changed", { session_id: "s1-aaaa", kind });
      await delay(30);
      await time.advance(120_000);
      assert.equal(h.posted.length, 0, kind);
      assert.deepEqual(h.storage.get("pending.v1"), {});
    } finally {
      h.stop();
      db.cleanup();
    }
  }
});

test("a channel change cancels the held question and tells the session", async () => {
  const { h, db, time } = await setup();
  try {
    await ask(h, "s1-aaaa", "Q");
    await h.reconfigure({ channel_id: "C_NEW" });
    await time.advance(120_000);
    assert.equal(h.posted.length, 0);
    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].message, /route changed/);
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("a held question older than its lifetime expires instead of posting", async () => {
  const db = makeDb();
  const time = fakeTime();
  const storage = new Map();
  const first = await setup({ db, time, storage });
  await ask(first.h, "s1-aaaa", "Q");
  first.h.stop();
  time.armed.clear();
  await time.advance(120_000 + 61 * 60_000);
  const second = await setup({ db, time, storage });
  try {
    await time.advance(0);
    assert.equal(second.h.posted.length, 0);
    assert.match(second.h.messages[0].message, /expired/);
  } finally {
    second.h.stop();
    db.cleanup();
  }
});

const pendingOf = (h) => h.storage.get("pending.v1") ?? {};

test("missing database at ask: actionable error, nothing posted, earlier pending ask kept", async () => {
  const db = makeDb();
  const { h, time } = await setup({ db });
  try {
    const first = idOf(await ask(h, "s1-aaaa", "Q1"));
    db.cleanup();
    const res = await ask(h, "s1-aaaa", "Q2");
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /event database is not readable/);
    assert.match(res.content[0].text, /NOT sent to Slack/);
    assert.match(res.content[0].text, /Ask the user directly in your chat response/);
    assert.deepEqual(Object.keys(pendingOf(h)), [first]);
    assert.equal(pendingOf(h)[first].question, "Q1");
    assert.equal(h.posted.length, 0);
    assert.equal(time.armed.size, 1);
  } finally {
    h.stop();
  }
});

test("missing database with no earlier ask: error, nothing held or posted", async () => {
  const db = makeDb({ create: false });
  const { h, time } = await setup({ db });
  try {
    const res = await ask(h, "s1-aaaa", "Q");
    assert.equal(res.isError, true);
    await time.advance(200_000);
    assert.equal(h.posted.length, 0);
    assert.deepEqual(pendingOf(h), {});
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("oversize question: error, nothing posted, earlier pending ask kept", async () => {
  const { h, db } = await setup();
  try {
    const first = idOf(await ask(h, "s1-aaaa", "Q1"));
    const res = await ask(h, "s1-aaaa", "x".repeat(3001));
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /too long.*limit 3000 bytes/s);
    assert.match(res.content[0].text, /Shorten it/);
    assert.deepEqual(Object.keys(pendingOf(h)), [first]);
    assert.equal(h.posted.length, 0);
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("pending state over budget: error, nothing posted, earlier pending ask kept", async () => {
  const db = makeDb();
  const time = fakeTime();
  const far = time.now() + 10 * 60 * 60_000;
  const rec = (session_id, question) => ({
    session_id, team_id: "T_TEST", channel_id: "C_TEST", question,
    created_at: time.now(), deadline: far, baseline: 0, attempts: 0,
  });
  const items = { q_0000000000a1: rec("s1-aaaa", "Q1") };
  for (let i = 0; i < 5; i++) items[`q_00000000000${i}`] = rec(`other-${i}`, "y".repeat(2900));
  const storage = new Map([["pending.v1", items]]);
  const { h } = await setup({ db, time, storage });
  try {
    const res = await ask(h, "s1-aaaa", "z".repeat(2900));
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Too many questions are already waiting/);
    assert.match(res.content[0].text, /NOT sent to Slack/);
    assert.equal(pendingOf(h).q_0000000000a1.question, "Q1");
    assert.equal(Object.keys(pendingOf(h)).length, 6);
    assert.equal(h.posted.length, 0);
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("database lost before the deadline: not posted; the session is told it could not verify", async () => {
  const { h, db, time } = await setup();
  try {
    const qid = idOf(await ask(h, "s1-aaaa", "Q"));
    db.cleanup();
    await time.advance(120_000);
    assert.equal(h.posted.length, 0);
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].session_id, "s1-aaaa");
    assert.match(h.messages[0].message, new RegExp(`${qid} was not posted`));
    assert.match(h.messages[0].message, /could not be read/);
    assert.match(h.messages[0].message, /ask them in your chat response/);
    assert.deepEqual(pendingOf(h), {});
  } finally {
    h.stop();
  }
});

test("a failed Slack post is never retried; the session is told once", async () => {
  const { h, db, time } = await setup();
  try {
    await ask(h, "s1-aaaa", "Q");
    h.worker.getAdapter().authVerified = false; // posting now throws
    await time.advance(120_000);
    await time.advance(60_000);
    await time.advance(600_000);
    assert.equal(h.posted.length, 0);
    assert.equal(time.armed.size, 0);
    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].message, /will not be retried/);
    assert.doesNotMatch(h.messages[0].message, /secret prompt text/);
    assert.deepEqual(pendingOf(h), {});
  } finally {
    h.stop();
    db.cleanup();
  }
});

/** Make the next sessions.list at the deadline run `during` before answering. */
function hookSessionsList(h, during) {
  let armed = false;
  h.host.onRequest("sessions.list", async () => {
    if (armed) {
      armed = false;
      await during();
    }
    return { sessions: h.state.sessions };
  });
  return () => {
    armed = true;
  };
}

test("race: session deleted while the label lookup is in flight is not posted", async () => {
  const { h, db, time } = await setup();
  try {
    await ask(h, "s1-aaaa", "Q");
    const arm = hookSessionsList(h, async () => {
      h.host.notify("session.lifecycle.changed", { session_id: "s1-aaaa", kind: "deleted" });
      await delay(30); // the stale list below still contains s1
    });
    arm();
    await time.advance(120_000);
    await delay(40);
    assert.equal(h.posted.length, 0);
    assert.equal(h.messages.length, 0);
    assert.deepEqual(pendingOf(h), {});
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("race: route change while the label lookup is in flight is not posted", async () => {
  const { h, db, time } = await setup();
  try {
    await ask(h, "s1-aaaa", "Q");
    const arm = hookSessionsList(h, async () => {
      await h.reconfigure({ channel_id: "C_NEW" });
    });
    arm();
    await time.advance(120_000);
    await delay(40);
    assert.equal(h.posted.length, 0);
    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].message, /route changed/);
    assert.deepEqual(pendingOf(h), {});
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("a session that is not live in sessions.list at the deadline is not posted or messaged", async () => {
  for (const sessions of [
    [SESSIONS[1]], // removed
    [{ ...SESSIONS[0], archived: true }, SESSIONS[1]],
    [{ ...SESSIONS[0], status: "trashed" }, SESSIONS[1]],
    [{ ...SESSIONS[0], deleted_at: "2026-01-01T00:00:00Z" }, SESSIONS[1]],
  ]) {
    const { h, db, time } = await setup();
    try {
      await ask(h, "s1-aaaa", "Q");
      h.state.sessions = sessions; // no lifecycle event (missed)
      await time.advance(120_000);
      assert.equal(h.posted.length, 0, JSON.stringify(sessions));
      assert.equal(h.messages.length, 0);
      assert.deepEqual(pendingOf(h), {});
    } finally {
      h.stop();
      db.cleanup();
    }
  }
});

test("sessions.list failing at the deadline: not posted; the session is told it could not verify", async () => {
  const { h, db, time } = await setup();
  try {
    await ask(h, "s1-aaaa", "Q");
    h.host.onRequest("sessions.list", () => {
      throw new Error("boom");
    });
    await time.advance(120_000);
    assert.equal(h.posted.length, 0);
    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].message, /could not verify this session/);
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("a session removed while the worker was offline is not posted after restart", async () => {
  const db = makeDb();
  const time = fakeTime();
  const storage = new Map();
  const first = await setup({ db, time, storage });
  await ask(first.h, "s1-aaaa", "Q");
  first.h.stop();
  time.armed.clear();
  await time.advance(200_000);
  const second = await setup({ db, time, storage, sessions: [SESSIONS[1]] });
  try {
    await time.advance(0);
    assert.equal(second.h.posted.length, 0);
    assert.equal(second.h.messages.length, 0);
    assert.deepEqual(second.h.storage.get("pending.v1"), {});
  } finally {
    second.h.stop();
    db.cleanup();
  }
});

test("concurrent first queries share one lazy node:sqlite load", async () => {
  const db = makeDb();
  try {
    const ev = new DashboardEvents({ path: db.path });
    const results = await Promise.all([ev.baseline("s1"), ev.baseline("s1"), ev.sawDashboardPrompt("s1", 0)]);
    assert.deepEqual(results, [0, 0, false]);
  } finally {
    db.cleanup();
  }
});

test("the event reader selects only seq/boolean and binds parameters", async () => {
  const db = makeDb();
  try {
    const ev = new DashboardEvents({ path: db.path });
    assert.equal(await ev.baseline("s1"), 0);
    db.prompt("s1");
    const base = await ev.baseline("s1");
    assert.equal(base, 1);
    assert.equal(await ev.sawDashboardPrompt("s1", base), false);
    assert.equal(await ev.sawDashboardPrompt("s1' OR 1=1 --", 0), false);
    db.prompt("s1");
    assert.equal(await ev.sawDashboardPrompt("s1", base), true);
    assert.equal(await new DashboardEvents({ path: join(db.path, "nope") }).baseline("s1"), null);
  } finally {
    db.cleanup();
  }
});
