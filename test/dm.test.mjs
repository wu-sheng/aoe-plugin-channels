// Slack DM session picker: offline end-to-end workflows over the harness.
// The plugin is configured with a direct-message channel (D...). Events come
// through the fake Socket Mode socket with realistic ts / event_id values, and
// every effect is awaited by bounded polling. Assertions avoid exact copy:
// they check structure (top-level vs thread, which session got what) and the
// presence of titles, statuses and short ids.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, delay } from "./harness.mjs";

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

const SECRET_PATH = "/home/secret-user/projects";

function session(id, title, tool, status, extra = {}) {
  return {
    id,
    title,
    tool,
    status,
    archived: false,
    snoozed: false,
    trashed: false,
    project_path: `${SECRET_PATH}/${title}`,
    worktree_path: `${SECRET_PATH}/${title}/.worktrees/main`,
    ...extra,
  };
}

const RUN = session("3f1c9a2e-7b44-4d1a-9c0e-5a6b7c8d9e01", "billing-api", "claude", "Running");
const WAIT = session("8a2d4c6e-1b3f-4e5a-8c7d-9e0f1a2b3c4d", "docs-site", "codex", "Waiting");
const IDLE = session("c5e7a9b1-2d4f-4a6c-8e0b-1c3d5e7f9a2b", "legacy-cron", "kiro", "Idle");
const STOP = session("e9b1d3f5-6a8c-4e0a-9b2d-4f6a8c0e2b4d", "old-migration", "claude", "Stopped");
const ERR = session("0d2f4b6a-8c1e-4a3c-9e5b-7d9f1b3d5f7a", "flaky-tests", "codex", "Error");
const ARCH = session("71aa22bb-33cc-44dd-55ee-66ff77aa88bb", "archived-thing", "claude", "Running", { archived: true });
const SNOOZE = session("72aa22bb-33cc-44dd-55ee-66ff77aa88bb", "snoozed-thing", "claude", "Running", { snoozed: true });
const TRASH = session("73aa22bb-33cc-44dd-55ee-66ff77aa88bb", "trashed-thing", "claude", "Waiting", { trashed: true });

const ALL = [RUN, WAIT, IDLE, STOP, ERR, ARCH, SNOOZE, TRASH];

// ---- helpers ----

let seq = 0;
function slackTs() {
  seq += 1;
  return `${Math.floor(Date.now() / 1000)}.${String(100000 + seq).padStart(6, "0")}`;
}
function newEventId() {
  seq += 1;
  return `Ev0${Date.now().toString(36).toUpperCase()}${seq.toString(36).toUpperCase().padStart(4, "0")}`;
}

/** Deliver one message event through Socket Mode. Returns its ts and event id. */
function dm(ws, { text, thread_ts, user = USER, team = TEAM, channel = DM, eventId, ts, extra = {} }) {
  const id = eventId ?? newEventId();
  const at = ts ?? slackTs();
  const event = {
    type: "message",
    channel,
    channel_type: channel.startsWith("D") ? "im" : "channel",
    user,
    text,
    ts: at,
    event_ts: at,
    client_msg_id: `cm-${id}`,
    ...extra,
  };
  if (thread_ts) event.thread_ts = thread_ts;
  ws.deliver({
    type: "events_api",
    envelope_id: `env-${id}-${seq}`,
    accepts_response_payload: false,
    retry_attempt: 0,
    payload: {
      token: "verification-unused",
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

/** Quiet period for negative checks (nothing should happen). */
const settle = () => delay(150);

async function start(opts = {}) {
  const h = makeHarness({ settings: SETTINGS, sessions: ALL, ...opts });
  await h.worker.ready;
  const ws = await h.waitForSocket();
  ws.deliver({ type: "hello" });
  await delay(20);
  return { h, ws };
}

/** Send a DM and wait until at least one Slack post results. Returns the new posts. */
async function command(h, ws, text, opts = {}) {
  const n = h.posted.length;
  dm(ws, { text, ...opts });
  await waitFor(() => h.posted.length > n, `a Slack post answering ${JSON.stringify(text)}`);
  await delay(40); // let a multi-post answer finish
  return h.posted.slice(n);
}

const topLevel = (posts) => posts.filter((p) => !p.thread_ts);
const allText = (posts) => posts.map((p) => String(p.text ?? "")).join("\n");

/** Number shown in front of the line that mentions `title` in a result list. */
function numberFor(text, title) {
  const line = text.split("\n").find((l) => /^\W*\d+[.)]/.test(l) && l.includes(title));
  assert.ok(line, `result list mentions ${title}`);
  const m = line.match(/(\d+)/);
  assert.ok(m, `line for ${title} is numbered`);
  return m[1];
}

/** Issue a pick command and return the new dedicated top-level root naming `s`. */
async function pick(h, ws, text, s, opts = {}) {
  const posts = await command(h, ws, text, opts);
  const root = topLevel(posts).find((p) => String(p.text).includes(s.title));
  assert.ok(root, `a new top-level root names ${s.title}`);
  assert.equal(root.channel, DM);
  return root;
}

/** Reply in a thread and wait for delivery to an agent session. Returns the message. */
async function sendInThread(h, ws, root, text) {
  const n = h.messages.length;
  dm(ws, { text, thread_ts: root.ts });
  await waitFor(() => h.messages.length > n, "delivery to a session");
  await delay(20);
  assert.equal(h.messages.length, n + 1, "exactly one delivery");
  return h.messages[n];
}

/** No session receives anything from replies in any of `posts`' threads. */
async function assertNoBinding(h, ws, posts) {
  const n = h.messages.length;
  for (const p of topLevel(posts)) dm(ws, { text: "are you there?", thread_ts: p.ts });
  await settle();
  assert.equal(h.messages.length, n, "no delivery from an unbound thread");
}

function questionIdIn(message) {
  const m = String(message).match(/\b(q_[0-9A-Za-z]+)\b/);
  assert.ok(m, "delivered message carries a question id");
  return m[1];
}

function assertNoPaths(h) {
  for (const p of h.posted) assert.ok(!String(p.text).includes(SECRET_PATH), "no filesystem path in Slack");
}

async function callReply(h, sessionId, questionId, message) {
  return h.host.request("mcp.tools.call", {
    server: "channels",
    session_id: sessionId,
    name: "reply",
    arguments: { question_id: questionId, message },
  });
}

// ---- workflows ----

test("natural-language request lists only active sessions with short ids and no paths", async () => {
  const { h, ws } = await start();
  try {
    const posts = await command(h, ws, "could you list active sessions?");
    const text = allText(posts);
    assert.ok(posts.every((p) => p.channel === DM));
    assert.ok(topLevel(posts).length >= 1, "a top-level answer to a top-level command");
    assert.ok(text.includes(RUN.title) && text.includes(WAIT.title));
    for (const s of [IDLE, STOP, ERR, ARCH, SNOOZE, TRASH]) assert.ok(!text.includes(s.title), `${s.title} hidden`);
    assert.ok(text.includes(RUN.tool) && text.includes(WAIT.tool));
    assert.match(text, /Running/i);
    assert.match(text, /Waiting/i);
    // Short unique id, not the full one.
    assert.ok(text.includes(RUN.id.slice(0, 4)) && !text.includes(RUN.id));
    assert.notEqual(numberFor(text, RUN.title), numberFor(text, WAIT.title));
    assertNoPaths(h);
    assert.equal(h.messages.length, 0, "a top-level DM is never forwarded");
  } finally {
    h.stop();
  }
});

test("'sessions' and 'list' are commands; other top-level text is never forwarded", async () => {
  const { h, ws } = await start();
  try {
    for (const cmd of ["sessions", "list", "active"]) {
      const text = allText(await command(h, ws, cmd));
      assert.ok(text.includes(RUN.title) && !text.includes(IDLE.title), cmd);
    }
    const all = allText(await command(h, ws, "all"));
    for (const s of [RUN, WAIT, IDLE, STOP, ERR]) assert.ok(all.includes(s.title), `all lists ${s.title}`);
    for (const s of [ARCH, SNOOZE, TRASH]) assert.ok(!all.includes(s.title), `all hides ${s.title}`);

    const help = await command(h, ws, "please fix the failing build in billing-api");
    assert.ok(help.length >= 1, "unknown text gets usage");
    await command(h, ws, "help");
    assert.equal(h.messages.length, 0);
    assertNoPaths(h);
  } finally {
    h.stop();
  }
});

test("search finds idle, stopped and errored sessions by title, tool and id prefix", async () => {
  const { h, ws } = await start();
  try {
    assert.ok(allText(await command(h, ws, "search LEGACY")).includes(IDLE.title), "case-insensitive title");
    assert.ok(allText(await command(h, ws, "find migration")).includes(STOP.title), "substring title");
    assert.ok(allText(await command(h, ws, `search ${ERR.id.slice(0, 6)}`)).includes(ERR.title), "id prefix");
    const byTool = allText(await command(h, ws, "search kiro"));
    assert.ok(byTool.includes(IDLE.title), "tool match");
    const hidden = allText(await command(h, ws, "search thing"));
    for (const s of [ARCH, SNOOZE, TRASH]) assert.ok(!hidden.includes(s.title), `${s.title} not searchable`);

    // An idle session found by search can be opened and receives the first message.
    const list = allText(await command(h, ws, "search legacy"));
    const root = await pick(h, ws, numberFor(list, IDLE.title), IDLE);
    const msg = await sendInThread(h, ws, root, "hello");
    assert.equal(msg.session_id, IDLE.id);
    assert.match(msg.message, /hello/);
    assertNoPaths(h);
  } finally {
    h.stop();
  }
});

test("duplicate titles are listed distinctly and never guessed", async () => {
  const dupA = session("aa11bb22-0000-4000-8000-000000000001", "api-server", "claude", "Running");
  const dupB = session("bb22cc33-0000-4000-8000-000000000002", "api-server", "codex", "Idle");
  const { h, ws } = await start({ sessions: [dupA, dupB, RUN] });
  try {
    const list = allText(await command(h, ws, "search api-server"));
    const lines = list.split("\n").filter((l) => /^\W*\d+[.)]/.test(l) && l.includes("api-server"));
    assert.equal(lines.length, 2, "both duplicates listed");
    assert.ok(list.includes("aa11") && list.includes("bb22"), "distinguishable by short id");

    // Ambiguous title: no root, no binding.
    const amb = await command(h, ws, "open api-server");
    await assertNoBinding(h, ws, amb);

    // Unique id prefix opens the exact session.
    const root = await pick(h, ws, `open ${dupB.id.slice(0, 8)}`, dupB);
    assert.equal((await sendInThread(h, ws, root, "hello")).session_id, dupB.id);

    // Unique title opens without listing.
    const root2 = await pick(h, ws, `open ${RUN.title}`, RUN);
    assert.equal((await sendInThread(h, ws, root2, "hello")).session_id, RUN.id);
  } finally {
    h.stop();
  }
});

test("numbered choice works top-level and as a reply inside the list thread", async () => {
  const { h, ws } = await start();
  try {
    const listPosts = await command(h, ws, "sessions");
    const listText = allText(listPosts);
    const listRoot = topLevel(listPosts)[0];

    // Top-level "open n".
    const rootA = await pick(h, ws, `open ${numberFor(listText, RUN.title)}`, RUN);
    // Threaded bare number in the list thread.
    const rootB = await pick(h, ws, numberFor(listText, WAIT.title), WAIT, { thread_ts: listRoot.ts });
    assert.notEqual(rootA.ts, rootB.ts);
    assert.notEqual(rootA.ts, listRoot.ts, "the pick gets its own dedicated root");

    const a = await sendInThread(h, ws, rootA, "hello A");
    const b = await sendInThread(h, ws, rootB, "hello B");
    assert.equal(a.session_id, RUN.id);
    assert.equal(b.session_id, WAIT.id);
    assert.match(a.message, /hello A/);
    assert.doesNotMatch(a.message, /hello B/);
    assert.match(a.message, /reply/i, "agent is told to answer with the reply tool");
    questionIdIn(a.message);
    assertNoPaths(h);
  } finally {
    h.stop();
  }
});

test("pagination gives full access beyond the first page", async () => {
  const many = Array.from({ length: 13 }, (_, i) =>
    session(`${(0x10000000 + i * 0x01111111).toString(16)}-aaaa-4bbb-8ccc-${String(i).padStart(12, "0")}`, `svc-${String(i).padStart(2, "0")}`, "claude", "Running"),
  );
  const { h, ws } = await start({ sessions: many });
  try {
    const first = allText(await command(h, ws, "sessions"));
    const shown1 = many.filter((s) => first.includes(s.title));
    assert.ok(shown1.length >= 1 && shown1.length <= 12, "first page is bounded");
    const next = allText(await command(h, ws, "next"));
    const shown2 = many.filter((s) => next.includes(s.title));
    const seen = new Set([...shown1, ...shown2].map((s) => s.id));
    assert.equal(seen.size, many.length, "two pages cover every session");
    const last = shown2.find((s) => !shown1.includes(s));
    assert.ok(last, "next shows new sessions");
    const root = await pick(h, ws, numberFor(next, last.title), last);
    assert.equal((await sendInThread(h, ws, root, "hi")).session_id, last.id);
    const prev = allText(await command(h, ws, "prev"));
    assert.ok(shown1.every((s) => prev.includes(s.title)), "prev returns to page one");
  } finally {
    h.stop();
  }
});

test("a pick uses the listed snapshot after reordering and refuses a stale session", async () => {
  const { h, ws } = await start({ sessions: [RUN, WAIT, IDLE] });
  try {
    const list = allText(await command(h, ws, "sessions"));
    const nRun = numberFor(list, RUN.title);
    const nWait = numberFor(list, WAIT.title);

    // Reorder and add a new active session in front: numbers keep the snapshot.
    const NEW = session("dddd0000-1111-4222-8333-444455556666", "brand-new", "claude", "Running");
    h.state.sessions = [NEW, IDLE, WAIT, RUN];
    const root = await pick(h, ws, nRun, RUN);
    assert.ok(!String(root.text).includes(NEW.title));
    assert.equal((await sendInThread(h, ws, root, "hello")).session_id, RUN.id);

    // The listed WAIT session is deleted before it is picked.
    h.state.sessions = [NEW, IDLE, RUN];
    const stale = await command(h, ws, nWait);
    assert.ok(stale.length >= 1, "the user is told");
    assert.ok(!topLevel(stale).some((p) => String(p.text).includes(NEW.title)), "no retarget to another session");
    await assertNoBinding(h, ws, stale);
    assert.ok(!h.messages.some((m) => m.session_id === WAIT.id || m.session_id === NEW.id));
  } finally {
    h.stop();
  }
});

test("unauthorized or irrelevant events have no effect", async () => {
  const { h, ws } = await start();
  try {
    const before = h.posted.length;
    dm(ws, { text: "sessions", user: "Uintruder" });
    dm(ws, { text: "sessions", team: "T9999ZZZZ" });
    dm(ws, { text: "sessions", channel: "D9999ZZZZ" });
    dm(ws, { text: "sessions", channel: "C0123ABCD" });
    dm(ws, { text: "sessions", extra: { bot_id: "B0123" } });
    dm(ws, { text: "sessions", user: "Ubot" });
    dm(ws, { text: "sessions", extra: { subtype: "message_changed" } });
    dm(ws, { text: "sessions", extra: { subtype: "bot_message" } });
    ws.deliver({
      type: "events_api",
      envelope_id: "env-reaction",
      payload: { team_id: TEAM, event_id: newEventId(), event: { type: "reaction_added", user: USER, item: { channel: DM } } },
    });
    await settle();
    assert.equal(h.posted.length, before, "nothing posted");

    // A bound thread ignores intruders too.
    const list = allText(await command(h, ws, "sessions"));
    const root = await pick(h, ws, numberFor(list, RUN.title), RUN);
    const posts = h.posted.length;
    dm(ws, { text: "rm -rf everything", thread_ts: root.ts, user: "Uintruder" });
    dm(ws, { text: "rm -rf everything", thread_ts: root.ts, team: "T9999ZZZZ" });
    dm(ws, { text: "rm -rf everything", thread_ts: root.ts, extra: { subtype: "message_changed" } });
    await settle();
    assert.equal(h.messages.length, 0);
    assert.equal(h.posted.length, posts);

    // The legitimate user still gets through (the checks above are not vacuous).
    assert.equal((await sendInThread(h, ws, root, "hello")).session_id, RUN.id);
  } finally {
    h.stop();
  }
});

test("a redelivered event acts once", async () => {
  const { h, ws } = await start();
  try {
    const n = h.posted.length;
    const first = dm(ws, { text: "sessions" });
    await waitFor(() => h.posted.length > n, "list");
    await delay(40);
    const afterFirst = h.posted.length;
    dm(ws, { text: "sessions", eventId: first.eventId, ts: first.ts }); // Socket Mode retry
    await settle();
    assert.equal(h.posted.length, afterFirst, "duplicate list not posted");

    const list = allText(h.posted.slice(n));
    const root = await pick(h, ws, numberFor(list, RUN.title), RUN);
    const m = h.messages.length;
    const ev = dm(ws, { text: "only once", thread_ts: root.ts });
    await waitFor(() => h.messages.length > m, "delivery");
    dm(ws, { text: "only once", thread_ts: root.ts, eventId: ev.eventId, ts: ev.ts });
    await settle();
    assert.equal(h.messages.length, m + 1);
  } finally {
    h.stop();
  }
});

test("bindings survive a restart: two threads keep their own sessions", async () => {
  const storage = new Map();
  let rootA;
  let rootB;
  {
    const { h, ws } = await start({ storage });
    try {
      const list = allText(await command(h, ws, "sessions"));
      rootA = await pick(h, ws, numberFor(list, RUN.title), RUN);
      rootB = await pick(h, ws, `open ${WAIT.id.slice(0, 8)}`, WAIT);
      await delay(30);
    } finally {
      h.stop();
    }
  }
  const { h, ws } = await start({ storage });
  try {
    const b = await sendInThread(h, ws, rootB, "for B after restart");
    const a = await sendInThread(h, ws, rootA, "for A after restart");
    assert.equal(a.session_id, RUN.id);
    assert.equal(b.session_id, WAIT.id);
    assert.match(a.message, /for A/);
    assert.match(b.message, /for B/);

    // The in-memory list snapshot did not survive: a bare number opens nothing.
    // (The restarted harness reuses fake ts values, so skip posts that collide
    // with the old roots; real Slack never reuses a ts.)
    const posts = await command(h, ws, "1");
    assert.ok(!allText(posts).includes(RUN.title) && !allText(posts).includes(WAIT.title));
    await assertNoBinding(h, ws, posts.filter((p) => p.ts !== rootA.ts && p.ts !== rootB.ts));
  } finally {
    h.stop();
  }
});

test("the agent answers with the reply tool; other sessions and revoked users are refused", async () => {
  const { h, ws } = await start();
  try {
    const list = allText(await command(h, ws, "sessions"));
    const root = await pick(h, ws, numberFor(list, RUN.title), RUN);
    const msg = await sendInThread(h, ws, root, "what is the status?");
    const qid = questionIdIn(msg.message);

    const n = h.posted.length;
    const ok = await callReply(h, RUN.id, qid, "All green <@U999> *bold*");
    assert.ok(!ok.isError, ok.content?.[0]?.text);
    const sent = h.posted.slice(n).find((p) => String(p.text).includes("All green"));
    assert.ok(sent, "reply posted");
    assert.equal(sent.channel, DM);
    assert.equal(sent.thread_ts, root.ts, "reply lands in the same thread");
    assert.ok(!String(sent.text).includes("<@U999>"), "mention escaped");

    // Another session cannot use this question id.
    const m = h.posted.length;
    const cross = await callReply(h, WAIT.id, qid, "hijack");
    assert.equal(cross.isError, true);
    assert.equal(h.posted.length, m);

    // A follow-up from the human reaches the same session again.
    assert.equal((await sendInThread(h, ws, root, "thanks")).session_id, RUN.id);

    // The user is removed from the allow-list: the agent can no longer post to their DM.
    await h.reconfigure({ allowed_user_ids: ["U0OTHER00"] });
    const k = h.posted.length;
    const revoked = await callReply(h, RUN.id, qid, "still there?");
    assert.equal(revoked.isError, true);
    assert.equal(h.posted.length, k);
  } finally {
    h.stop();
  }
});

test("archived or snoozed sessions are not messaged; the user is told", async () => {
  const { h, ws } = await start({ sessions: [RUN, WAIT] });
  try {
    const list = allText(await command(h, ws, "sessions"));
    const rootA = await pick(h, ws, numberFor(list, RUN.title), RUN);
    const rootB = await pick(h, ws, numberFor(list, WAIT.title), WAIT);

    // Archived with a lifecycle event.
    h.state.sessions = [{ ...RUN, archived: true }, WAIT];
    h.host.notify("session.lifecycle.changed", { session_id: RUN.id, kind: "archived", at: new Date().toISOString() });
    await delay(40);
    let n = h.posted.length;
    dm(ws, { text: "are you there?", thread_ts: rootA.ts });
    await waitFor(() => h.posted.slice(n).some((p) => p.thread_ts === rootA.ts), "feedback in the archived thread");
    await settle();
    assert.equal(h.messages.length, 0);

    // Snoozed without any lifecycle event: the fresh session list decides.
    h.state.sessions = [{ ...WAIT, snoozed: true }];
    n = h.posted.length;
    dm(ws, { text: "are you there?", thread_ts: rootB.ts });
    await waitFor(() => h.posted.slice(n).some((p) => p.thread_ts === rootB.ts), "feedback in the snoozed thread");
    await settle();
    assert.equal(h.messages.length, 0, "no delivery to another session either");
  } finally {
    h.stop();
  }
});

test("an unbound thread reply is not routed anywhere", async () => {
  const { h, ws } = await start();
  try {
    dm(ws, { text: "hello?", thread_ts: slackTs() });
    await settle();
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
  }
});

test("a failed delivery is reported without claiming success", async () => {
  const { h, ws } = await start();
  try {
    const list = allText(await command(h, ws, "sessions"));
    const root = await pick(h, ws, numberFor(list, RUN.title), RUN);
    let n = h.posted.length;
    await sendInThread(h, ws, root, "first");
    await waitFor(() => h.posted.slice(n).some((p) => p.thread_ts === root.ts), "receipt in the thread");
    const success = h.posted.slice(n).find((p) => p.thread_ts === root.ts).text;

    h.setMessageError({ kind: "worker_not_ready" });
    n = h.posted.length;
    const m = h.messages.length;
    dm(ws, { text: "second", thread_ts: root.ts });
    await waitFor(() => h.posted.slice(n).some((p) => p.thread_ts === root.ts), "failure feedback in the thread");
    assert.equal(h.messages.length, m);
    const feedback = h.posted.slice(n).filter((p) => p.thread_ts === root.ts).map((p) => p.text);
    assert.ok(!feedback.includes(success), "failure is not reported as the success receipt");

    // Transient: the binding stays and the next reply goes through.
    h.setMessageError(null);
    assert.equal((await sendInThread(h, ws, root, "third")).session_id, RUN.id);
  } finally {
    h.stop();
  }
});

test("a session list failure is reported and recovers", async () => {
  const { h, ws } = await start();
  try {
    h.host.onRequest("sessions.list", () => {
      throw new Error("host unavailable");
    });
    const posts = await command(h, ws, "sessions");
    assert.ok(!allText(posts).includes(RUN.title));
    assert.equal(h.messages.length, 0);

    h.host.onRequest("sessions.list", () => ({ sessions: h.state.sessions }));
    assert.ok(allText(await command(h, ws, "sessions")).includes(RUN.title));
  } finally {
    h.stop();
  }
});

test("a binding that cannot be stored is reported and never delivers", async () => {
  const { h, ws } = await start();
  try {
    const list = allText(await command(h, ws, "sessions"));
    // Fail the first storage write that records the chosen session, once.
    let failed = false;
    h.host.onRequest("plugin.storage.set", ({ key, value }) => {
      if (!failed && JSON.stringify(value).includes(RUN.id)) {
        failed = true;
        throw new Error("storage quota");
      }
      h.storage.set(key, JSON.parse(JSON.stringify(value)));
      return {};
    });
    const posts = await command(h, ws, numberFor(list, RUN.title));
    await waitFor(() => failed, "the binding write");
    await delay(40);
    const all = h.posted.slice(h.posted.indexOf(posts[0]));
    assert.ok(all.length >= 1, "the user is told");
    await assertNoBinding(h, ws, all);
  } finally {
    h.stop();
  }
});

test("a C... channel route ignores top-level messages as before", async () => {
  const { h, ws } = await start({ settings: { ...SETTINGS, channel_id: "C0123ABCD" } });
  try {
    dm(ws, { text: "sessions", channel: "C0123ABCD" });
    await settle();
    assert.equal(h.posted.length, 0);
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
  }
});
