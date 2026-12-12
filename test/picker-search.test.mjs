// DM session search through rankSessions: phrasing, the session_search_agent
// setting, and detached agent searches. rankSessions is replaced by a stub on
// the service, so no agent process, network or real settings are involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, delay } from "./harness.mjs";

const TEAM = "T0123ABCD";
const DM = "D0123ABCD";
const USER = "U0123ABCD";

const BASE = {
  team_id: TEAM,
  channel_id: DM,
  allowed_user_ids: [USER],
  question_ttl_minutes: 60,
  max_active_questions: 50,
};

const session = (id, title, tool, status) => ({ id, title, tool, status, archived: false, snoozed: false, trashed: false });
const RUN = session("3f1c9a2e-7b44-4d1a-9c0e-5a6b7c8d9e01", "billing-api", "claude", "Running");
const WAIT = session("8a2d4c6e-1b3f-4e5a-8c7d-9e0f1a2b3c4d", "docs-site", "codex", "Waiting");
const IDLE = session("c5e7a9b1-2d4f-4a6c-8e0b-1c3d5e7f9a2b", "legacy-cron", "kiro", "Idle");
const ALL = [RUN, WAIT, IDLE];

let seq = 0;
function dm(ws, { text, thread_ts, user = USER }) {
  seq += 1;
  const id = `EvS${seq.toString(36).toUpperCase().padStart(6, "0")}`;
  const ts = `${Math.floor(Date.now() / 1000)}.${String(200000 + seq).padStart(6, "0")}`;
  const event = { type: "message", channel: DM, channel_type: "im", user, text, ts, event_ts: ts, client_msg_id: `cm-${id}` };
  if (thread_ts) event.thread_ts = thread_ts;
  ws.deliver({
    type: "events_api",
    envelope_id: `env-${id}`,
    accepts_response_payload: false,
    retry_attempt: 0,
    payload: { team_id: TEAM, api_app_id: "A0123ABCD", type: "event_callback", event_id: id, event_time: 1, event },
  });
}

async function waitFor(pred, what, timeoutMs = 2000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await delay(5);
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

/** A rankSessions stub. Literal (agent "") calls answer at once; agent calls wait on `gate()`. */
function makeRanker() {
  const r = { calls: [], running: 0, maxRunning: 0, gates: [] };
  r.fn = async (query, sessions, { agent }) => {
    r.calls.push({ query, agent, ids: sessions.map((s) => s.id), keys: sessions.map((s) => Object.keys(s).sort()) });
    if (agent !== "claude") {
      const q = query.toLowerCase();
      return { ids: sessions.filter((s) => s.title.includes(q) || s.tool.includes(q)).map((s) => s.id), assisted: false };
    }
    r.running += 1;
    r.maxRunning = Math.max(r.maxRunning, r.running);
    const d = deferred();
    r.gates.push(d);
    try {
      return await d.promise;
    } finally {
      r.running -= 1;
    }
  };
  return r;
}

async function start(settings = {}) {
  const h = makeHarness({ settings: { ...BASE, ...settings }, sessions: ALL });
  await h.worker.ready;
  const ws = await h.waitForSocket();
  ws.deliver({ type: "hello" });
  await delay(20);
  const ranker = makeRanker();
  h.worker.getService().rankSessions = ranker.fn;
  return { h, ws, ranker };
}

async function command(h, ws, text, opts = {}) {
  const n = h.posted.length;
  dm(ws, { text, ...opts });
  await waitFor(() => h.posted.length > n, `a post answering ${JSON.stringify(text)}`);
  await delay(30);
  return h.posted.slice(n);
}

const text = (posts) => posts.map((p) => String(p.text ?? "")).join("\n");
const roots = (posts) => posts.filter((p) => !p.thread_ts && /^New thread with/.test(p.text));

async function openThread(h, ws, s) {
  await command(h, ws, "all");
  const posts = await command(h, ws, `open ${s.id.slice(0, 8)}`);
  const root = roots(posts).find((p) => p.text.includes(s.title));
  assert.ok(root, `a thread opened for ${s.title}`);
  return root;
}

test("config: session_search_agent accepts only claude, defaults to empty and reloads", async () => {
  const { h } = await start({ session_search_agent: "  Claude " });
  try {
    assert.equal(h.worker.getService().config.sessionSearchAgent, "claude");
    await h.reconfigure({ session_search_agent: "claude; rm -rf ~" });
    assert.equal(h.worker.getService().config.sessionSearchAgent, "");
    await h.reconfigure({ session_search_agent: "claude" });
    assert.equal(h.worker.getService().config.sessionSearchAgent, "claude");
    delete h.state.settings.session_search_agent;
    await h.reconfigure({});
    assert.equal(h.worker.getService().config.sessionSearchAgent, "");
  } finally {
    h.stop();
  }
  const plain = await start();
  try {
    assert.equal(plain.h.worker.getService().config.sessionSearchAgent, "");
  } finally {
    plain.h.stop();
  }
});

test("search phrasing goes to rankSessions; listing requests do not", async () => {
  const { h, ws, ranker } = await start();
  try {
    const cases = [
      ["search billing", "billing"],
      ["find docs", "docs"],
      ["could you find the session about billing?", "billing"],
      ["which session is about docs?", "docs"],
      ["Can you search for sessions related to cron", "cron"],
    ];
    for (const [msg, q] of cases) {
      const before = ranker.calls.length;
      await command(h, ws, msg);
      assert.equal(ranker.calls.length, before + 1, msg);
      assert.equal(ranker.calls.at(-1).query, q, msg);
      assert.equal(ranker.calls.at(-1).agent, "", "no agent unless configured");
    }
    // Only id, title, tool and status reach the ranker.
    assert.deepEqual(ranker.calls[0].keys[0], ["id", "status", "title", "tool"]);

    const before = ranker.calls.length;
    const posts = await command(h, ws, "could you list active sessions?");
    assert.equal(ranker.calls.length, before, "listing is not a search");
    assert.match(text(posts), /Active sessions/);
    assert.ok(text(posts).includes(RUN.title) && !text(posts).includes(IDLE.title));
  } finally {
    h.stop();
  }
});

test("local search keeps numbered picking from the ranked order", async () => {
  const { h, ws, ranker } = await start();
  try {
    ranker.fn = async () => ({ ids: [IDLE.id, "not-a-session", RUN.id, IDLE.id], assisted: false });
    h.worker.getService().rankSessions = ranker.fn;
    const posts = await command(h, ws, "search work");
    const t = text(posts);
    assert.match(t, /Sessions matching "work" \(1-2 of 2\)/);
    assert.ok(t.indexOf(IDLE.title) < t.indexOf(RUN.title), "rank order kept");
    assert.equal(roots(posts).length, 0, "no auto-select");
    const picked = await command(h, ws, "2");
    assert.ok(roots(picked).some((p) => p.text.includes(RUN.title)));
  } finally {
    h.stop();
  }
});

test("agent search runs detached: thread replies flow, bare numbers wait, suggestions are labeled", async () => {
  const { h, ws, ranker } = await start({ session_search_agent: "claude" });
  try {
    const root = await openThread(h, ws, WAIT);
    await command(h, ws, "sessions"); // an older list the in-flight search must retire

    const ack = await command(h, ws, "which session is about money?");
    assert.match(text(ack), /Searching for "money"/);
    await waitFor(() => ranker.gates.length === 1, "the agent call");
    assert.equal(ranker.calls.at(-1).agent, "claude");

    // An ordinary thread reply is delivered while the agent call is pending.
    const n = h.messages.length;
    dm(ws, { text: "status update please", thread_ts: root.ts });
    await waitFor(() => h.messages.length > n, "thread reply delivery");
    assert.equal(h.messages[n].session_id, WAIT.id);

    // A bare number cannot pick from the older `sessions` list.
    const waitMsg = await command(h, ws, "1");
    assert.match(text(waitMsg), /Still searching/);
    assert.equal(roots(waitMsg).length, 0);
    assert.match(text(await command(h, ws, "next")), /Still searching/);

    // IDLE disappears before the result lands: fresh revalidation drops it.
    h.state.sessions = [RUN, WAIT];
    const count = h.posted.length;
    ranker.gates[0].resolve({ ids: [IDLE.id, RUN.id, "bogus"], assisted: true });
    await waitFor(() => h.posted.length > count, "search results");
    await delay(30);
    const result = text(h.posted.slice(count));
    assert.match(result, /Suggested sessions for "money" \(1\)/);
    assert.match(result, /Suggestions may be wrong/);
    assert.ok(result.includes(RUN.title) && !result.includes(IDLE.title));
    assert.equal(roots(h.posted.slice(count)).length, 0, "no auto-select");

    const picked = await command(h, ws, "1");
    assert.ok(roots(picked).some((p) => p.text.includes(RUN.title)));
  } finally {
    h.stop();
  }
});

test("one agent call at a time; superseded and retired searches are ignored", async () => {
  const { h, ws, ranker } = await start({ session_search_agent: "claude" });
  try {
    await command(h, ws, "find alpha");
    await waitFor(() => ranker.gates.length === 1, "first agent call");
    await command(h, ws, "find beta"); // queued behind the running call
    await command(h, ws, "find gamma"); // replaces beta in the queue
    await delay(30);
    assert.equal(ranker.gates.length, 1, "no second concurrent agent call");

    const count = h.posted.length;
    ranker.gates[0].resolve({ ids: [RUN.id], assisted: true });
    await waitFor(() => ranker.gates.length === 2, "the queued search starts");
    assert.equal(ranker.calls.filter((c) => c.agent === "claude").at(-1).query, "gamma");
    assert.equal(h.posted.length, count, "stale alpha results are not posted");

    // `sessions` retires gamma; its late result is ignored too.
    const listed = await command(h, ws, "sessions");
    ranker.gates[1].resolve({ ids: [IDLE.id], assisted: true });
    await h.worker.getService().picker.agentTask;
    await delay(50);
    assert.ok(!h.posted.some((p) => /Suggested sessions/.test(p.text)), "no stale suggestions");
    assert.equal(ranker.maxRunning, 1);

    // Numbers still pick from the `sessions` list.
    const n = Number(text(listed).split("\n").find((l) => l.includes(WAIT.title)).match(/^(\d+)\./)[1]);
    const picked = await command(h, ws, String(n));
    assert.ok(roots(picked).some((p) => p.text.includes(WAIT.title)));
  } finally {
    h.stop();
  }
});

test("agent results are dropped when the route no longer allows the user", async () => {
  const { h, ws, ranker } = await start({ session_search_agent: "claude" });
  try {
    await command(h, ws, "find money");
    await waitFor(() => ranker.gates.length === 1, "agent call");
    await h.reconfigure({ allowed_user_ids: ["U9999ZZZZ"] });
    const count = h.posted.length;
    ranker.gates[0].resolve({ ids: [RUN.id], assisted: true });
    await h.worker.getService().picker.agentTask;
    await delay(50);
    assert.equal(h.posted.length, count, "nothing posted after the allowlist change");
    assert.equal(h.worker.getService().picker.searching.size, 0, "in-flight marker cleaned up");
  } finally {
    h.stop();
  }
});

test("a failing or slow agent falls back to the local ranking", async () => {
  const { h, ws, ranker } = await start({ session_search_agent: "claude" });
  try {
    const picker = h.worker.getService().picker;
    picker.agentTimeoutMs = 50;
    const count = h.posted.length;
    dm(ws, { text: "find billing" });
    await waitFor(() => ranker.gates.length === 1, "agent call");
    await waitFor(() => h.posted.slice(count).some((p) => /Sessions matching "billing"/.test(p.text)), "fallback results");
    assert.ok(picker.agentBusy, "slot held until the agent call settles");
    ranker.gates[0].resolve({ ids: [IDLE.id], assisted: true });
    await picker.agentTask;
    assert.equal(picker.agentBusy, false);
    await delay(30);
    assert.ok(!h.posted.some((p) => /Suggested sessions/.test(p.text)), "late agent result ignored");

    h.worker.getService().rankSessions = async (q, s, { agent }) => {
      if (agent) throw new Error("boom");
      return { ids: [WAIT.id], assisted: false };
    };
    const posts = await command(h, ws, "find docs");
    await picker.agentTask;
    await delay(30);
    assert.ok(h.posted.slice(-3).some((p) => p.text.includes(WAIT.title)), String(text(posts)));
  } finally {
    h.stop();
  }
});
