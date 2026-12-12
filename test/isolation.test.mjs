// Multi-session isolation: replies land in the exact originating session, even
// interleaved and after other sessions have asked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, delay } from "./harness.mjs";

const CONFIGURED = {
  team_id: "T_TEST",
  channel_id: "C_TEST",
  allowed_user_ids: ["Ualice", "Ubob"],
  question_ttl_minutes: 60,
  max_active_questions: 50,
};

async function ask(h, session, question) {
  const res = await h.host.request("mcp.tools.call", {
    server: "channels",
    session_id: session,
    name: "ask",
    arguments: { question },
  });
  const qid = res.content[0].text.match(/question_id=(q_[0-9a-f]+)/)[1];
  const ts = h.posted[h.posted.length - 1].ts;
  return { qid, ts };
}

function reply(ws, { thread_ts, user = "Ualice", text, eventId }) {
  ws.deliver({
    type: "events_api",
    envelope_id: `env-${eventId}`,
    payload: {
      team_id: "T_TEST",
      event_id: eventId,
      event: { type: "message", channel: "C_TEST", user, text, ts: `${Math.random()}`, thread_ts },
    },
  });
}

test("three sessions ask; each reply routes only to its own session", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const ws = await h.waitForSocket();
    ws.deliver({ type: "hello" });

    const a = await ask(h, "sA", "A?");
    const b = await ask(h, "sB", "B?");
    const c = await ask(h, "sC", "C?");
    assert.equal(h.posted.length, 3);

    // Answer out of order: C, then A, then B.
    reply(ws, { thread_ts: c.ts, text: "ans-C", eventId: "e1" });
    reply(ws, { thread_ts: a.ts, text: "ans-A", eventId: "e2" });
    reply(ws, { thread_ts: b.ts, text: "ans-B", eventId: "e3", user: "Ubob" });
    await delay(40);

    const bySession = Object.fromEntries(h.messages.map((m) => [m.session_id, m.message]));
    assert.equal(Object.keys(bySession).length, 3);
    assert.match(bySession.sA, /ans-A/);
    assert.match(bySession.sB, /ans-B/);
    assert.match(bySession.sC, /ans-C/);
    // No cross-talk: A's session never saw B's or C's answer.
    assert.doesNotMatch(bySession.sA, /ans-B|ans-C/);
  } finally {
    h.stop();
  }
});

test("a reply in an unknown thread is never forwarded to any session", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const ws = await h.waitForSocket();
    ws.deliver({ type: "hello" });
    await ask(h, "sA", "A?");

    reply(ws, { thread_ts: "9999.0000", text: "orphan", eventId: "eX" });
    await delay(30);
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
  }
});

test("state survives a simulated worker restart (durable correlation)", async () => {
  const shared = { settings: CONFIGURED };
  const h1 = makeHarness(shared);
  let ts;
  try {
    await h1.worker.ready;
    await h1.waitForSocket();
    const a = await ask(h1, "sA", "persist?");
    ts = a.ts;
    await delay(10); // let the store persist.
  } finally {
    h1.stop();
  }

  // New worker, same backing storage map carried over.
  const h2 = makeHarness(shared);
  h2.storage.clear();
  for (const [k, v] of h1.storage) h2.storage.set(k, v);
  try {
    await h2.worker.ready;
    const ws = await h2.waitForSocket();
    ws.deliver({ type: "hello" });
    reply(ws, { thread_ts: ts, text: "late answer", eventId: "eL" });
    await delay(30);
    assert.equal(h2.messages.length, 1);
    assert.equal(h2.messages[0].session_id, "sA");
    assert.match(h2.messages[0].message, /late answer/);
  } finally {
    h2.stop();
  }
});
