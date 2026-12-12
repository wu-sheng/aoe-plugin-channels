// native-api against a temp acp_events.db, a fake serve.token and a local
// stub HTTP server on 127.0.0.1. No live AoE, no external network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, chmodSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadRequest, resolveRequest } from "../src/native-api.mjs";

const TOKEN = "a".repeat(64);
const N1 = "0123456789abcdef0123456789abcdef";
const N2 = "fedcba9876543210fedcba9876543210";
const T = Date.now() - 60_000;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "aoe-native-api-"));
  const path = join(dir, "acp_events.db");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE acp_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, discriminant TEXT, PRIMARY KEY (session_id, seq));
    CREATE INDEX idx_acp_events_session_seq ON acp_events(session_id, seq);
    CREATE INDEX idx_acp_events_session_created_at ON acp_events(session_id, created_at);
    CREATE INDEX idx_acp_events_session_discriminant_seq ON acp_events(session_id, discriminant, seq);`);
  let seq = 0;
  const ins = db.prepare("INSERT INTO acp_events VALUES (?, ?, ?, ?, ?)");
  const add = (sid, event, at) => {
    const json = JSON.stringify(event);
    ins.run(sid, ++seq, json, at, Object.keys(event)[0]);
  };
  const token = (value = TOKEN, mode = 0o600) => {
    const p = join(dir, "serve.token");
    writeFileSync(p, value + "\n", { mode });
    chmodSync(p, mode);
  };
  return { dir, path, add, token, done: () => (db.close(), rmSync(dir, { recursive: true, force: true })) };
}

const approval = (nonce, options) => ({
  ApprovalRequested: {
    approval: { nonce, tool_call: { id: "t", title: "Bash" }, destructive: false, options, choice: false, requested_at: "x", resolved: null },
  },
});
const OPTS = [
  { option_id: "once", name: "Allow", kind: "allow_once" },
  { option_id: "always", name: "Always", kind: "allow_always" },
  { option_id: "no", name: "Deny", kind: "reject_once" },
  { option_id: "never", name: "Never", kind: "reject_always" },
];
const ask = (nonce) => ({
  ElicitationRequested: {
    elicitation: {
      nonce,
      message: "Pick",
      mode: "form",
      questions: [{ field_key: "chart", required: true, kind: "single_select", options: [{ value: "a", label: "A" }] }],
      requested_at: "x",
      resolved: null,
    },
  },
});

async function stub(status = 204) {
  const calls = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, type: req.headers["content-type"], body });
      if (status === "hang") return;
      res.writeHead(status, status === 302 ? { location: "http://127.0.0.1:1/x" } : {});
      res.end("detail");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { calls, port: server.address().port, close: () => (server.closeAllConnections(), new Promise((r) => server.close(r))) };
}

test("loadRequest returns the exact pending object only", async () => {
  const f = fixture();
  try {
    f.add("s1", approval(N1, OPTS), T);
    f.add("s1", ask(N2), T + 1);
    const a = { sessionId: "s1", nonce: N1, kind: "approval", createdAt: T };
    const q = { sessionId: "s1", nonce: N2, kind: "question", createdAt: T + 1 };
    assert.equal((await loadRequest(f.path, a)).options.length, 4);
    assert.equal((await loadRequest(f.path, q)).questions[0].field_key, "chart");
    // wrong createdAt, wrong kind, wrong session, bad components
    assert.equal(await loadRequest(f.path, { ...a, createdAt: T + 5 }), null);
    assert.equal(await loadRequest(f.path, { ...a, kind: "question" }), null);
    assert.equal(await loadRequest(f.path, { ...a, sessionId: "s2" }), null);
    assert.equal(await loadRequest(f.path, { ...a, sessionId: "../x" }), null);
    assert.equal(await loadRequest(f.path, { ...a, nonce: "abc" }), null);
    assert.equal(await loadRequest(join(f.dir, "missing.db"), a), null);
    // resolved
    f.add("s1", { ElicitationResolved: { nonce: N2, outcome: "Accepted", answers: [] } }, T + 2);
    assert.equal(await loadRequest(f.path, q), null);
    // reset by turn end
    f.add("s1", { Stopped: { reason: "cancelled" } }, T + 3);
    assert.equal(await loadRequest(f.path, a), null);
    // nonce reused later: only the new createdAt matches
    f.add("s1", approval(N1, OPTS), T + 4);
    assert.equal(await loadRequest(f.path, a), null);
    assert.ok(await loadRequest(f.path, { ...a, createdAt: T + 4 }));
  } finally {
    f.done();
  }
});

test("resolveRequest posts authenticated bodies to the exact local route", async () => {
  const f = fixture();
  const s = await stub(204);
  try {
    f.token();
    f.add("s1", approval(N1, OPTS), T);
    f.add("s1", ask(N2), T + 1);
    const a = { sessionId: "s1", nonce: N1, kind: "approval", createdAt: T };
    const q = { sessionId: "s1", nonce: N2, kind: "question", createdAt: T + 1 };
    assert.equal(await resolveRequest(f.path, a, { decision: "Allow", option_id: "once" }, { port: s.port }), "ok");
    assert.equal(await resolveRequest(f.path, q, { action: "accept", answers: { chart: "a" } }, { port: s.port }), "ok");
    assert.equal(await resolveRequest(f.path, q, { action: "decline" }, { port: s.port }), "ok");
    assert.deepEqual(
      s.calls.map((c) => [c.method, c.url, c.auth, c.type]),
      [
        ["POST", `/api/sessions/s1/acp/approvals/${N1}`, `Bearer ${TOKEN}`, "application/json"],
        ["POST", `/api/sessions/s1/acp/elicitations/${N2}`, `Bearer ${TOKEN}`, "application/json"],
        ["POST", `/api/sessions/s1/acp/elicitations/${N2}`, `Bearer ${TOKEN}`, "application/json"],
      ],
    );
    assert.deepEqual(JSON.parse(s.calls[0].body), { decision: "Allow", option_id: "once" });
  } finally {
    await s.close();
    f.done();
  }
});

test("resolveRequest refuses persistent, mismatched and malformed answers before posting", async () => {
  const f = fixture();
  const s = await stub(204);
  try {
    f.token();
    f.add("s1", approval(N1, OPTS), T);
    f.add("s1", ask(N2), T + 1);
    f.add("s2", approval(N1, undefined), T);
    const a = { sessionId: "s1", nonce: N1, kind: "approval", createdAt: T };
    const q = { sessionId: "s1", nonce: N2, kind: "question", createdAt: T + 1 };
    const o = { port: s.port };
    for (const body of [
      { decision: "AllowAlways", option_id: "always" },
      { decision: "Allow", option_id: "always" },
      { decision: "Deny", option_id: "never" },
      { decision: "Allow" }, // AoE could fall back to allow_always
      { decision: "Deny" },
      { decision: "Allow", option_id: "no" }, // decision/kind mismatch
      { decision: "Allow", option_id: "missing" },
      { decision: "Cancelled", option_id: "once" },
      null,
      "Allow",
    ]) {
      assert.equal(await resolveRequest(f.path, a, body, o), "invalid", JSON.stringify(body));
    }
    assert.equal(await resolveRequest(f.path, { ...a, sessionId: "s2" }, { decision: "Allow", option_id: "once" }, o), "invalid");
    for (const body of [
      { action: "open" },
      { action: "accept", answers: { other: "a" } },
      { action: "accept", answers: { chart: { x: 1 } } },
      { action: "accept" },
      { action: "decline", extra: 1 },
    ]) {
      assert.equal(await resolveRequest(f.path, q, body, o), "invalid", JSON.stringify(body));
    }
    assert.equal(await resolveRequest(f.path, { ...a, nonce: "x/../y" }, { decision: "Cancelled" }, o), "invalid");
    assert.equal(await resolveRequest(f.path, a, { decision: "Cancelled" }, { port: 0 }), "invalid");
    assert.equal(await resolveRequest(f.path, { ...a, createdAt: T + 9 }, { decision: "Cancelled" }, o), "stale");
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
    f.done();
  }
});

test("resolveRequest maps daemon statuses and never follows redirects", async () => {
  const f = fixture();
  try {
    f.token();
    f.add("s1", approval(N1, OPTS), T);
    const a = { sessionId: "s1", nonce: N1, kind: "approval", createdAt: T };
    const body = { decision: "Deny", option_id: "no" };
    for (const [status, want] of [
      [404, "stale"],
      [422, "invalid"],
      [401, "unknown"],
      [500, "unknown"],
      [302, "unknown"],
    ]) {
      const s = await stub(status);
      try {
        assert.equal(await resolveRequest(f.path, a, body, { port: s.port }), want, String(status));
        assert.equal(s.calls.length, 1);
      } finally {
        await s.close();
      }
    }
    // nothing listening
    const s = await stub(204);
    const port = s.port;
    await s.close();
    assert.equal(await resolveRequest(f.path, a, body, { port }), "unknown");
  } finally {
    f.done();
  }
});

test("resolveRequest hits the deadline on a hung daemon", { timeout: 15_000 }, async () => {
  const f = fixture();
  const s = await stub("hang");
  try {
    f.token();
    f.add("s1", approval(N1, OPTS), T);
    const a = { sessionId: "s1", nonce: N1, kind: "approval", createdAt: T };
    const t0 = Date.now();
    assert.equal(await resolveRequest(f.path, a, { decision: "Cancelled" }, { port: s.port }), "unknown");
    assert.ok(Date.now() - t0 < 10_000);
  } finally {
    await s.close();
    f.done();
  }
});

test("resolveRequest rejects unsafe or malformed serve.token without posting", async () => {
  const f = fixture();
  const s = await stub(204);
  try {
    f.add("s1", approval(N1, OPTS), T);
    const a = { sessionId: "s1", nonce: N1, kind: "approval", createdAt: T };
    const run = () => resolveRequest(f.path, a, { decision: "Cancelled" }, { port: s.port });
    assert.equal(await run(), "unknown"); // missing
    f.token(TOKEN, 0o644);
    assert.equal(await run(), "unknown"); // group/other readable
    f.token("not a token", 0o600);
    assert.equal(await run(), "unknown");
    rmSync(join(f.dir, "serve.token"));
    const real = join(f.dir, "real.token");
    writeFileSync(real, TOKEN, { mode: 0o600 });
    symlinkSync(real, join(f.dir, "serve.token"));
    assert.equal(await run(), "unknown"); // symlink
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
    f.done();
  }
});
