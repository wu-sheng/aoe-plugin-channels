// readNative against a temp SQLite file shaped like AoE 1.28's acp_events
// (src/events/mod.rs schema and indexes). No live DB, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readNative } from "../src/native.mjs";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function fixture({ indexes = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aoe-native-"));
  const path = join(dir, "acp_events.db");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE acp_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, discriminant TEXT, PRIMARY KEY (session_id, seq))`);
  if (indexes) {
    db.exec(`CREATE INDEX idx_acp_events_session_seq ON acp_events(session_id, seq);
      CREATE INDEX idx_acp_events_session_created_at ON acp_events(session_id, created_at);
      CREATE INDEX idx_acp_events_session_discriminant_seq ON acp_events(session_id, discriminant, seq);`);
  }
  const seqs = new Map();
  const ins = db.prepare("INSERT INTO acp_events VALUES (?, ?, ?, ?, ?)");
  const add = (sid, event, at) => {
    const seq = (seqs.get(sid) ?? 0) + 1;
    seqs.set(sid, seq);
    const json = JSON.stringify(event);
    ins.run(sid, seq, json, at, json.match(/"([^"]*)"/)[1]);
  };
  return { path, db, add, done: () => (db.close(), rmSync(dir, { recursive: true, force: true })) };
}

const prompt = (extra = {}) => ({ UserPromptSent: { text: "secret prompt", origin: "dashboard", ...extra } });
const approval = (nonce) => ({
  ApprovalRequested: {
    approval: {
      nonce,
      tool_call: { id: "t", title: "rm -rf secret" },
      destructive: true,
      options: [{ id: "allow", name: "Allow" }],
      choice: false,
      requested_at: "2027-01-15T08:00:00Z",
      resolved: null,
    },
  },
});
const ask = (nonce, mode = "form") => ({
  ElicitationRequested: {
    elicitation: {
      nonce,
      message: "Which secret chart?",
      title: null,
      description: null,
      tool_call_id: "t2",
      mode,
      questions: [],
      requested_at: "2027-01-15T08:00:00Z",
      resolved: null,
    },
  },
});

test("reports open native cards, drops resolved, cancelled and reset ones", async () => {
  const f = fixture();
  try {
    const t = NOW - 10 * MIN;
    // s1: old card ended by Stopped, then a live approval + question, one resolved.
    f.add("s1", prompt(), t);
    f.add("s1", approval("old"), t + 1);
    f.add("s1", { Stopped: { reason: "cancelled" } }, t + 2);
    f.add("s1", prompt(), t + 3);
    f.add("s1", approval("a1"), t + 4);
    f.add("s1", ask("q1"), t + 5);
    f.add("s1", ask("q-done"), t + 6);
    f.add("s1", { ElicitationResolved: { nonce: "q-done", outcome: "Answered", answers: [] } }, t + 7);
    f.add("s1", ask("url", "url"), t + 8);
    // s2: approval cancelled on restart, another cleared by SessionCleared.
    f.add("s2", approval("c1"), t);
    f.add("s2", { ApprovalResolved: { nonce: "c1", decision: "Cancelled" } }, t + 1);
    f.add("s2", approval("c2"), t + 2);
    f.add("s2", "SessionCleared", t + 3);
    // s3: not listed, ignored.
    f.add("s3", approval("x"), t);

    const r = await readNative(f.path, ["s1", "s2", 42], NOW);
    assert.deepEqual(r.pending, [
      { sessionId: "s1", kind: "approval", nonce: "a1", createdAt: t + 4 },
      { sessionId: "s1", kind: "question", nonce: "q1", createdAt: t + 5 },
    ]);
    assert.equal(r.webAt, t + 3);
    assert.ok(!JSON.stringify(r).includes("secret"), "no text leaves SQLite");
  } finally {
    f.done();
  }
});

test("webAt: latest real dashboard prompt within 30 minutes, across sessions", async () => {
  const f = fixture();
  try {
    f.add("s1", prompt(), NOW - 40 * MIN); // too old
    f.add("s1", prompt({ synthesized: true }), NOW - 2 * MIN);
    f.add("s1", prompt({ origin_plugin: "p" }), NOW - 2 * MIN);
    f.add("s2", prompt(), NOW - 20 * MIN);
    f.add("s2", prompt({ origin_session: "s1" }), NOW - 1 * MIN);
    f.add("s2", approval("a"), NOW - 30_000); // approvals are not activity
    assert.equal((await readNative(f.path, ["s1", "s2"], NOW)).webAt, NOW - 20 * MIN);
    assert.deepEqual(await readNative(f.path, ["s1"], NOW), { webAt: 0, pending: [] });
    assert.deepEqual(await readNative(f.path, [], NOW), { webAt: 0, pending: [] });
  } finally {
    f.done();
  }
});

test("forced index: a DB without AoE's discriminant index fails closed", async () => {
  // native.mjs uses INDEXED BY, so it can never fall back to a full scan.
  const f = fixture({ indexes: false });
  try {
    f.add("s1", approval("a"), NOW);
    assert.equal(await readNative(f.path, ["s1"], NOW), null);
  } finally {
    f.done();
  }
});

test("null on missing file or bad arguments", async () => {
  assert.equal(await readNative(join(tmpdir(), "nope-aoe-native", "x.db"), ["s1"], NOW), null);
  const f = fixture();
  try {
    f.add("s1", approval("a"), NOW);
    assert.equal((await readNative(f.path, ["s1"], NOW)).pending.length, 1);
    assert.equal(await readNative(f.path, "s1", NOW), null);
    assert.equal(await readNative(f.path, ["s1"], "now"), null);
  } finally {
    f.done();
  }
});
