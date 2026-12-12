// Lifecycle respect and delivery-failure cleanup: correlations for sessions
// that are gone are dropped, so we stop trying to message them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, delay } from "./harness.mjs";

const CONFIGURED = {
  team_id: "T_TEST",
  channel_id: "C_TEST",
  allowed_user_ids: ["Ualice"],
  question_ttl_minutes: 60,
  max_active_questions: 50,
};

function reply(ws, thread_ts, eventId, text = "x") {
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

async function askThread(h) {
  await h.host.request("mcp.tools.call", {
    server: "channels",
    session_id: "s1",
    name: "ask",
    arguments: { question: "q" },
  });
  return h.posted[h.posted.length - 1].ts;
}

test("a session_not_found on delivery drops the correlation", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const ws = await h.waitForSocket();
    ws.deliver({ type: "hello" });
    const ts = await askThread(h);

    h.setMessageError({ kind: "session_not_found" });
    reply(ws, ts, "e1");
    await delay(30);
    assert.equal(h.messages.length, 0); // delivery failed.

    // Correlation should now be gone: a later reply (even once delivery works
    // again) is not routed anywhere.
    h.setMessageError(null);
    reply(ws, ts, "e2");
    await delay(30);
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
  }
});

test("a deleted-session lifecycle event drops its correlations", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const ws = await h.waitForSocket();
    ws.deliver({ type: "hello" });
    const ts = await askThread(h);

    h.host.notify("session.lifecycle.changed", { session_id: "s1", kind: "deleted", at: "2026-01-01T00:00:00Z" });
    await delay(30);

    reply(ws, ts, "e1");
    await delay(30);
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
  }
});

test("a transient delivery error keeps the correlation for later", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const ws = await h.waitForSocket();
    ws.deliver({ type: "hello" });
    const ts = await askThread(h);

    h.setMessageError({ kind: "worker_not_ready" }); // retryable, not terminal.
    reply(ws, ts, "e1");
    await delay(30);
    assert.equal(h.messages.length, 0);

    // The correlation is still there; a fresh reply now gets through.
    h.setMessageError(null);
    reply(ws, ts, "e2");
    await delay(30);
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].session_id, "s1");
  } finally {
    h.stop();
  }
});
