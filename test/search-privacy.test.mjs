// Agent-assisted DM search privacy gates: just before session titles go to
// Claude, the picker rechecks the route, the job and the setting. rankSessions
// is a stub on the service, so no agent process or network is involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, delay } from "./harness.mjs";

const TEAM = "T0123ABCD";
const DM = "D0123ABCD";
const USER = "U0123ABCD";
const BASE = { team_id: TEAM, channel_id: DM, allowed_user_ids: [USER], question_ttl_minutes: 60, max_active_questions: 50 };

const session = (id, title, tool, status) => ({ id, title, tool, status, archived: false, snoozed: false, trashed: false });
const RUN = session("3f1c9a2e-7b44-4d1a-9c0e-5a6b7c8d9e01", "billing-api", "claude", "Running");
const WAIT = session("8a2d4c6e-1b3f-4e5a-8c7d-9e0f1a2b3c4d", "docs-site", "codex", "Waiting");
const ALL = [RUN, WAIT];

let seq = 0;
function dm(ws, text) {
  seq += 1;
  const id = `EvP${seq.toString(36).toUpperCase().padStart(6, "0")}`;
  const ts = `${Math.floor(Date.now() / 1000)}.${String(300000 + seq).padStart(6, "0")}`;
  ws.deliver({
    type: "events_api",
    envelope_id: `env-${id}`,
    accepts_response_payload: false,
    retry_attempt: 0,
    payload: {
      team_id: TEAM, api_app_id: "A0123ABCD", type: "event_callback", event_id: id, event_time: 1,
      event: { type: "message", channel: DM, channel_type: "im", user: USER, text, ts, event_ts: ts, client_msg_id: `cm-${id}` },
    },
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

async function start() {
  const h = makeHarness({ settings: { ...BASE, session_search_agent: "claude" }, sessions: ALL });
  await h.worker.ready;
  const ws = await h.waitForSocket();
  ws.deliver({ type: "hello" });
  await delay(20);
  const svc = h.worker.getService();
  const r = { calls: [], gates: [] };
  svc.rankSessions = async (query, sessions, { agent }) => {
    r.calls.push({ query, agent });
    if (agent !== "claude") {
      return { ids: sessions.filter((s) => s.title.includes(query)).map((s) => s.id), assisted: true }; // must be ignored
    }
    const d = deferred();
    r.gates.push(d);
    return d.promise;
  };
  // Optionally hold the session list fetched by the detached agent search.
  const list = { hold: null };
  const host = svc.host;
  const orig = host.sessionsList.bind(host);
  host.sessionsList = async () => {
    const held = list.hold && /runAgent/.test(new Error().stack ?? "");
    const result = await orig();
    if (held) {
      const d = list.hold;
      list.hold = null;
      list.waiting = true;
      await d.promise;
    }
    return result;
  };
  return { h, ws, r, list, picker: svc.picker };
}

const claudeCalls = (r) => r.calls.filter((c) => c.agent === "claude");
const suggested = (h) => h.posted.some((p) => /Suggested sessions/.test(String(p.text)));

test("route change during the session list: no Claude call, nothing posted", async () => {
  const { h, ws, r, list, picker } = await start();
  try {
    list.hold = deferred();
    const gate = list.hold;
    dm(ws, "find billing");
    await waitFor(() => list.waiting, "agent search holding the session list");
    await h.reconfigure({ allowed_user_ids: ["U9999ZZZZ"] });
    const count = h.posted.length;
    gate.resolve();
    await picker.agentTask;
    await delay(30);
    assert.equal(claudeCalls(r).length, 0, "Claude never invoked");
    assert.equal(h.posted.length, count, "nothing posted");
    assert.equal(picker.searching.size, 0);
  } finally {
    h.stop();
  }
});

test("setting disabled during the session list: local ranking only, not assisted", async () => {
  const { h, ws, r, list, picker } = await start();
  try {
    list.hold = deferred();
    const gate = list.hold;
    dm(ws, "find billing");
    await waitFor(() => list.waiting, "agent search holding the session list");
    await h.reconfigure({ session_search_agent: "" });
    gate.resolve();
    await picker.agentTask;
    await waitFor(() => h.posted.some((p) => /Sessions matching "billing"/.test(String(p.text))), "local results");
    assert.equal(claudeCalls(r).length, 0, "Claude never invoked");
    assert.ok(!suggested(h), "not posted as assisted");
  } finally {
    h.stop();
  }
});

test("setting disabled while a Claude call runs: result not posted as assisted", async () => {
  const { h, ws, r, picker } = await start();
  try {
    dm(ws, "find billing");
    await waitFor(() => r.gates.length === 1, "Claude call");
    await h.reconfigure({ session_search_agent: "" });
    r.gates[0].resolve({ ids: [WAIT.id], assisted: true });
    await picker.agentTask;
    await waitFor(() => h.posted.some((p) => /Sessions matching "billing"/.test(String(p.text))), "local results");
    assert.ok(!suggested(h), "not posted as assisted");
  } finally {
    h.stop();
  }
});

test("queued search: setting disabled before it runs uses local ranking only", async () => {
  const { h, ws, r, picker } = await start();
  try {
    const n0 = h.posted.length;
    dm(ws, "find billing");
    await waitFor(() => r.gates.length === 1, "first Claude call");
    // The same user's newer search supersedes the running one and waits in the
    // queue while the first Claude call still holds the slot.
    dm(ws, "find docs");
    await waitFor(() => h.posted.slice(n0).filter((p) => /Searching for/.test(String(p.text))).length === 2, "second search queued");
    assert.equal(picker.searchQueue.size, 1);
    await h.reconfigure({ session_search_agent: "" });
    r.gates[0].resolve({ ids: [RUN.id], assisted: true });
    await waitFor(() => !picker.agentBusy && picker.searchQueue.size === 0, "queue drained");
    await picker.agentTask;
    await waitFor(() => h.posted.some((p) => /Sessions matching "docs"/.test(String(p.text))), "local results for the queued search");
    assert.equal(claudeCalls(r).length, 1, "queued search never invoked Claude");
    assert.ok(!suggested(h), "not posted as assisted");
  } finally {
    h.stop();
  }
});

test("queued search: route change before it runs invokes no Claude and posts nothing", async () => {
  const { h, ws, r, picker } = await start();
  try {
    const n0 = h.posted.length;
    dm(ws, "find billing");
    await waitFor(() => r.gates.length === 1, "first Claude call");
    dm(ws, "find docs");
    await waitFor(() => h.posted.slice(n0).filter((p) => /Searching for/.test(String(p.text))).length === 2, "second search queued");
    await h.reconfigure({ allowed_user_ids: ["U9999ZZZZ"] });
    const count = h.posted.length;
    r.gates[0].resolve({ ids: [RUN.id], assisted: true });
    await waitFor(() => !picker.agentBusy && picker.searchQueue.size === 0, "queue drained");
    await picker.agentTask;
    await delay(30);
    assert.equal(claudeCalls(r).length, 1, "queued search never invoked Claude");
    assert.equal(h.posted.length, count, "nothing posted");
    assert.equal(picker.searching.size, 0);
  } finally {
    h.stop();
  }
});
