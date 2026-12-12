// Reply-tool detection for DM deliveries: only sessions this worker actually saw
// list or call its MCP tools count as having `reply`. An older Claude session
// (started before installation, never touched our MCP server) gets the one-use
// fallback command; a session that listed the tools does not; archiving clears
// the evidence. Offline over the harness, with a temporary status file (which
// enables the fallback) and temp dirs only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeHarness, delay } from "./harness.mjs";

const TEAM = "T0123ABCD";
const DM = "D0123ABCD";
const USER = "U0123ABCD";
const SETTINGS = { team_id: TEAM, channel_id: DM, allowed_user_ids: [USER], question_ttl_minutes: 60 };

const session = (id, title) => ({ id, title, tool: "claude", status: "Running", archived: false, snoozed: false, trashed: false });
const OLD = session("0b1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f", "legacy-claude");
const LIVE = session("5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f", "active-claude");

let seq = 0;
function dm(ws, { text, thread_ts }) {
  seq += 1;
  const ts = `${Math.floor(Date.now() / 1000)}.${String(100000 + seq).padStart(6, "0")}`;
  const event = { type: "message", channel: DM, channel_type: "im", user: USER, text, ts, event_ts: ts, client_msg_id: `cm-${seq}` };
  if (thread_ts) event.thread_ts = thread_ts;
  ws.deliver({
    type: "events_api",
    envelope_id: `env-det-${seq}`,
    accepts_response_payload: false,
    retry_attempt: 0,
    payload: { team_id: TEAM, api_app_id: "A0123ABCD", type: "event_callback", event_id: `EvDET${seq}`, event_time: 0, event },
  });
}

async function waitFor(pred, what, timeoutMs = 3000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await delay(10);
  }
}

async function pick(h, ws, s) {
  const n = h.posted.length;
  dm(ws, { text: `open ${s.title}` });
  await waitFor(() => h.posted.slice(n).some((p) => !p.thread_ts && String(p.text).includes(s.title)), `root for ${s.title}`);
  await delay(40);
  return h.posted.slice(n).find((p) => !p.thread_ts && String(p.text).includes(s.title));
}

async function deliver(h, ws, root, text) {
  const n = h.messages.length;
  dm(ws, { text, thread_ts: root.ts });
  await waitFor(() => h.messages.length > n, "delivery to a session");
  await delay(100);
  assert.equal(h.messages.length, n + 1, "exactly one delivery");
  return h.messages[n];
}

const FALLBACK = /ONLY IF the `reply` tool is not available/;

test("fallback only for sessions without observed MCP tool use; archive revokes evidence", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aoe-ch-detect-"));
  const h = makeHarness({
    settings: SETTINGS,
    sessions: [OLD, LIVE],
    env: { XDG_CONFIG_HOME: dir },
    presencePath: join(dir, "channels.json"),
    readNative: async () => ({ webAt: 0, pending: [] }),
    statusPath: join(dir, "slack-status.json"),
    statusOptions: { pid: process.pid, isAlive: () => false },
  });
  t.after(async () => {
    await h.worker.shutdown();
    h.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await h.worker.ready;
  await h.worker.resumed;
  assert.ok(h.worker.getDMReturn(), "fallback enabled by the status path");
  const ws = await h.waitForSocket();
  ws.deliver({ type: "hello" });
  await delay(20);

  // LIVE lists the tools through AoE's native endpoint; OLD never touches our server.
  const listed = await h.host.request("mcp.tools.list", { server: "channels", session_id: LIVE.id });
  assert.ok(listed.tools.some((x) => x.name === "reply"));

  const oldMsg = await deliver(h, ws, await pick(h, ws, OLD), "hello old");
  assert.equal(oldMsg.session_id, OLD.id);
  assert.match(oldMsg.message, FALLBACK, "older Claude session without MCP evidence gets the one-use command");
  assert.match(oldMsg.message, /AOE_DM_KEY=[0-9a-f]{64}/);

  const liveRoot = await pick(h, ws, LIVE);
  const liveMsg = await deliver(h, ws, liveRoot, "hello live");
  assert.equal(liveMsg.session_id, LIVE.id);
  assert.doesNotMatch(liveMsg.message, FALLBACK, "session that listed the tools gets no fallback");
  assert.doesNotMatch(liveMsg.message, /AOE_DM_KEY=/);

  // A tool call alone is evidence too: OLD now replies through MCP.
  const qid = /question_id=(q_[0-9A-Za-z]+)/.exec(oldMsg.message)?.[1];
  assert.ok(qid);
  await h.host.request("mcp.tools.call", { server: "channels", session_id: OLD.id, name: "reply", arguments: { question_id: qid, message: "hi" } });
  const oldMsg2 = await deliver(h, ws, await pick(h, ws, OLD), "again old");
  assert.doesNotMatch(oldMsg2.message, FALLBACK, "a tool call counts as evidence");

  // Archive LIVE: evidence is dropped. When it comes back, it needs new evidence.
  h.state.sessions = [OLD, { ...LIVE, archived: true }];
  h.host.notify("session.lifecycle.changed", { session_id: LIVE.id, kind: "archived", at: new Date().toISOString() });
  await delay(60);
  h.state.sessions = [OLD, LIVE];
  const revived = await deliver(h, ws, await pick(h, ws, LIVE), "after archive");
  assert.equal(revived.session_id, LIVE.id);
  assert.match(revived.message, FALLBACK, "archive revoked the observed evidence");
});
