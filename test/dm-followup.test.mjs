// Follow-up questions in Slack DM conversations: ask({question_id}) posts into
// the existing thread for that ID instead of starting a new root. Offline,
// over the harness, aligned with dm.test.mjs. One session is picked twice
// (two roots, two conversation IDs); the user moves between the threads and
// the agent answers each in its own thread. Refusals must post nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeHarness, delay } from "./harness.mjs";
import { eventsDbPath } from "../src/dashboard.mjs";

const TEAM = "T0123ABCD";
const DM = "D0123ABCD";
const USER = "U0123ABCD";

const SETTINGS = {
  team_id: TEAM,
  channel_id: DM,
  allowed_user_ids: [USER],
  question_ttl_minutes: 60,
  max_active_questions: 50,
};

function session(id, title, tool, status) {
  return { id, title, tool, status, archived: false, snoozed: false, trashed: false };
}

const RUN = session("3f1c9a2e-7b44-4d1a-9c0e-5a6b7c8d9e01", "billing-api", "claude", "Running");
const OTHER = session("8a2d4c6e-1b3f-4e5a-8c7d-9e0f1a2b3c4d", "docs-site", "codex", "Waiting");
const SESSIONS = [RUN, OTHER];

// ---- helpers (same shapes as dm.test.mjs) ----

let seq = 0;
function slackTs() {
  seq += 1;
  return `${Math.floor(Date.now() / 1000)}.${String(100000 + seq).padStart(6, "0")}`;
}
function newEventId() {
  seq += 1;
  return `Ev0${Date.now().toString(36).toUpperCase()}${seq.toString(36).toUpperCase().padStart(4, "0")}`;
}

function dm(ws, { text, thread_ts, user = USER, team = TEAM, channel = DM }) {
  const id = newEventId();
  const at = slackTs();
  const event = {
    type: "message",
    channel,
    channel_type: "im",
    user,
    text,
    ts: at,
    event_ts: at,
    client_msg_id: `cm-${id}`,
  };
  if (thread_ts) event.thread_ts = thread_ts;
  ws.deliver({
    type: "events_api",
    envelope_id: `env-${id}-${seq}`,
    accepts_response_payload: false,
    retry_attempt: 0,
    payload: {
      team_id: team,
      api_app_id: "A0123ABCD",
      type: "event_callback",
      event_id: id,
      event_time: Math.floor(Date.now() / 1000),
      event,
    },
  });
  return { ts: at, eventId: id };
}

async function waitFor(pred, what = "condition", timeoutMs = 2000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await delay(10);
  }
}

const settle = () => delay(150);
const topLevel = (posts) => posts.filter((p) => !p.thread_ts);

/** Temp XDG_CONFIG_HOME holding an empty AoE 1.28-shaped acp_events table. */
function makeDb() {
  const xdg = mkdtempSync(join(tmpdir(), "aoe-ch-dmfu-"));
  const env = { XDG_CONFIG_HOME: xdg };
  mkdirSync(join(xdg, "agent-of-empires"), { recursive: true });
  const db = new DatabaseSync(eventsDbPath(env));
  db.exec(
    "CREATE TABLE acp_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, discriminant TEXT NOT NULL, created_at TEXT NOT NULL, event_json TEXT NOT NULL)",
  );
  db.close();
  return { env, cleanup: () => rmSync(xdg, { recursive: true, force: true }) };
}

async function start({ settings = SETTINGS, env } = {}) {
  const h = makeHarness({ settings, sessions: SESSIONS, env });
  await h.worker.ready;
  await h.worker.resumed;
  const ws = await h.waitForSocket();
  ws.deliver({ type: "hello" });
  await delay(20);
  return { h, ws };
}

async function command(h, ws, text, opts = {}) {
  const n = h.posted.length;
  dm(ws, { text, ...opts });
  await waitFor(() => h.posted.length > n, `a Slack post answering ${JSON.stringify(text)}`);
  await delay(40);
  return h.posted.slice(n);
}

async function pick(h, ws, text, s) {
  const posts = await command(h, ws, text);
  const root = topLevel(posts).find((p) => String(p.text).includes(s.title));
  assert.ok(root, `a new top-level root names ${s.title}`);
  assert.equal(root.channel, DM);
  return root;
}

/** Reply in a thread, wait for the single delivery and its receipt to settle. */
async function sendInThread(h, ws, root, text) {
  const n = h.messages.length;
  dm(ws, { text, thread_ts: root.ts });
  await waitFor(() => h.messages.length > n, "delivery to a session");
  await settle(); // let the receipt post finish before the caller snapshots h.posted
  assert.equal(h.messages.length, n + 1, "exactly one delivery");
  return h.messages[n];
}

function questionIdIn(message) {
  const m = String(message).match(/\b(q_[0-9A-Za-z]+)\b/);
  assert.ok(m, "delivered message carries a question id");
  return m[1];
}

const call = (h, sessionId, name, args) =>
  h.host.request("mcp.tools.call", { server: "channels", session_id: sessionId, name, arguments: args });
const ask = (h, sessionId, args) => call(h, sessionId, "ask", args);
const reply = (h, sessionId, question_id, message) => call(h, sessionId, "reply", { question_id, message });
const resultText = (res) => String(res?.content?.[0]?.text ?? "");

/** Call ask and return the posts it produced, after a quiet period. */
async function askAndCollect(h, sessionId, args) {
  const n = h.posted.length;
  const res = await ask(h, sessionId, args);
  await settle();
  return { res, posts: h.posted.slice(n) };
}

/** The tool refused and nothing was posted anywhere (no thread, no new root). */
async function assertRefusedSilently(h, sessionId, args, what) {
  const { res, posts } = await askAndCollect(h, sessionId, args);
  assert.equal(res.isError, true, `${what}: ask is refused (${resultText(res)})`);
  assert.deepEqual(posts, [], `${what}: nothing posted to Slack`);
}

/** Two roots for ONE session via `open <title>`, then A, B, A traffic. */
async function twoThreads(h, ws) {
  const rootA = await pick(h, ws, `open ${RUN.title}`, RUN);
  const rootB = await pick(h, ws, `open ${RUN.title}`, RUN);
  assert.notEqual(rootA.ts, rootB.ts, "each pick starts its own root");

  const a1 = await sendInThread(h, ws, rootA, "first in A");
  const b1 = await sendInThread(h, ws, rootB, "first in B");
  const a2 = await sendInThread(h, ws, rootA, "back in A");
  for (const m of [a1, b1, a2]) assert.equal(m.session_id, RUN.id);

  const qidA = questionIdIn(a1.message);
  const qidB = questionIdIn(b1.message);
  assert.notEqual(qidA, qidB, "the two threads have distinct conversation IDs");
  assert.equal(questionIdIn(a2.message), qidA, "returning to A carries A's ID again");
  assert.match(a1.message, /first in A/);
  assert.match(b1.message, /first in B/);
  assert.match(a2.message, /back in A/);
  assert.ok(!a1.message.includes(qidB) && !a2.message.includes(qidB), "A's prompts never mention B's ID");
  assert.ok(!b1.message.includes(qidA), "B's prompt never mentions A's ID");
  for (const m of [a1, b1, a2]) {
    assert.match(m.message, /\breply\b/, "prompt names the reply tool");
    assert.match(m.message, /\bask\b/, "prompt names the ask tool for follow-up questions");
  }
  return { rootA, rootB, qidA, qidB };
}

// ---- tests ----

test("ask with a DM conversation ID posts in that thread at once, even with a dashboard wait", async () => {
  const db = makeDb();
  const { h, ws } = await start({ settings: { ...SETTINGS, dashboard_wait_seconds: 120 }, env: db.env });
  try {
    const { rootA, rootB, qidA, qidB } = await twoThreads(h, ws);

    // Follow-up question into thread A: immediate, not held for the dashboard.
    const qA = "Which chart should come first, revenue or churn?";
    const { res, posts } = await askAndCollect(h, RUN.id, { question_id: qidA, question: qA });
    assert.ok(!res.isError, resultText(res));
    assert.equal(posts.length, 1, "exactly one Slack post");
    assert.equal(posts[0].channel, DM);
    assert.equal(posts[0].thread_ts, rootA.ts, "the question lands in thread A");
    assert.ok(String(posts[0].text).includes("revenue or churn"), "the question text is posted");
    assert.ok(resultText(res).includes(qidA), "the result names thread A's ID");
    const held = h.storage.get("pending.v1") ?? {};
    assert.ok(!Object.values(held).some((r) => r?.session_id === RUN.id), "nothing held for the dashboard");

    // reply into B stays in B.
    const n = h.posted.length;
    const rb = await reply(h, RUN.id, qidB, "Answer for B");
    assert.ok(!rb.isError, resultText(rb));
    const inB = h.posted.slice(n);
    assert.equal(inB.length, 1);
    assert.equal(inB[0].thread_ts, rootB.ts, "reply lands in thread B");
    assert.ok(String(inB[0].text).includes("Answer for B"));

    // The user's answer in A still reaches the same session with A's ID.
    const ans = await sendInThread(h, ws, rootA, "revenue");
    assert.equal(ans.session_id, RUN.id);
    assert.equal(questionIdIn(ans.message), qidA);

    // A plain ask without an ID still follows the dashboard wait: held, nothing posted.
    const plain = await askAndCollect(h, RUN.id, { question: "Unrelated question?" });
    assert.ok(!plain.res.isError, resultText(plain.res));
    assert.deepEqual(plain.posts, [], "plain ask is held by the dashboard wait");
  } finally {
    h.stop();
    db.cleanup();
  }
});

test("ask with an ID is refused for another session, a revoked user, an empty or unknown ID", async () => {
  const { h, ws } = await start();
  try {
    const { qidA } = await twoThreads(h, ws);
    const question = "Should I deploy now?";

    await assertRefusedSilently(h, OTHER.id, { question_id: qidA, question }, "another session");
    await assertRefusedSilently(h, RUN.id, { question_id: "", question }, "empty ID");
    await assertRefusedSilently(h, RUN.id, { question_id: "   ", question }, "blank ID");
    await assertRefusedSilently(h, RUN.id, { question_id: "q_doesnotexist0000", question }, "unknown ID");

    // The checks above are not vacuous: the owning session may still use the ID.
    const ok = await askAndCollect(h, RUN.id, { question_id: qidA, question });
    assert.ok(!ok.res.isError, resultText(ok.res));
    assert.equal(ok.posts.length, 1);

    // The DM user loses membership: the ID can no longer post anywhere.
    await h.reconfigure({ allowed_user_ids: ["U0OTHER00"] });
    await assertRefusedSilently(h, RUN.id, { question_id: qidA, question }, "revoked user");
    assert.equal(h.messages.filter((m) => m.session_id === OTHER.id).length, 0, "nothing reached the other session");
  } finally {
    h.stop();
  }
});

test("ask without an ID still starts a root; the answer there gets a follow-up via ask with its ID", async () => {
  const { h, ws } = await start();
  try {
    const first = await askAndCollect(h, RUN.id, { question: "Ship the migration today?" });
    assert.ok(!first.res.isError, resultText(first.res));
    assert.equal(first.posts.length, 1);
    const root = first.posts[0];
    assert.equal(root.channel, DM);
    assert.ok(!root.thread_ts, "a plain ask starts a new top-level root");
    const qid = resultText(first.res).match(/question_id=(q_[0-9A-Za-z]+)/)?.[1];
    assert.ok(qid, "ask returns a question id");

    const ans = await sendInThread(h, ws, root, "yes, after lunch");
    assert.equal(ans.session_id, RUN.id);
    assert.equal(questionIdIn(ans.message), qid);
    assert.match(ans.message, /after lunch/);

    const follow = await askAndCollect(h, RUN.id, { question_id: qid, question: "Before or after the backup?" });
    assert.ok(!follow.res.isError, resultText(follow.res));
    assert.equal(follow.posts.length, 1);
    assert.equal(follow.posts[0].thread_ts, root.ts, "the follow-up stays in the asking thread");
    assert.ok(String(follow.posts[0].text).includes("Before or after the backup?"));

    // Another session cannot follow up in this thread either.
    await assertRefusedSilently(h, OTHER.id, { question_id: qid, question: "hijack?" }, "another session");
  } finally {
    h.stop();
  }
});

test("a stale DM follow-up ID after the route changes to a channel posts nothing", async () => {
  const { h, ws } = await start();
  try {
    const { qidA } = await twoThreads(h, ws);
    const CHANNEL = "C0123ABCD";
    await h.reconfigure({ channel_id: CHANNEL });
    await settle();

    await assertRefusedSilently(h, RUN.id, { question_id: qidA, question: "Still revenue first?" }, "stale DM ID");

    // Not vacuous: the new route is live, and a plain ask still opens a channel root.
    const plain = await askAndCollect(h, RUN.id, { question: "New topic?" });
    assert.ok(!plain.res.isError, resultText(plain.res));
    assert.equal(plain.posts.length, 1);
    assert.equal(plain.posts[0].channel, CHANNEL);
    assert.ok(!plain.posts[0].thread_ts, "a plain ask starts a channel root");
  } finally {
    h.stop();
  }
});
