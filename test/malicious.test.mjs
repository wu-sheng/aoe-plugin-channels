// Malicious, duplicate and unrelated inbound events. Everything here must be
// dropped: wrong workspace, wrong channel, disallowed user, our own/bot
// messages, edits/deletes, non-thread chatter, and duplicate deliveries.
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

async function setup() {
  const h = makeHarness({ settings: CONFIGURED });
  await h.worker.ready;
  const ws = await h.waitForSocket();
  ws.deliver({ type: "hello" });
  const res = await h.host.request("mcp.tools.call", {
    server: "channels",
    session_id: "s1",
    name: "ask",
    arguments: { question: "ok?" },
  });
  const thread_ts = h.posted[0].ts;
  return { h, ws, thread_ts, res };
}

function env(payloadEvent, { team = "T_TEST", eventId = "E", envelope = "ENV" } = {}) {
  return {
    type: "events_api",
    envelope_id: envelope,
    payload: { team_id: team, event_id: eventId, event: payloadEvent },
  };
}

test("rejects events from another workspace", async () => {
  const { h, ws, thread_ts } = await setup();
  try {
    ws.deliver(
      env(
        { type: "message", channel: "C_TEST", user: "Ualice", text: "x", ts: "1.1", thread_ts },
        { team: "T_EVIL", eventId: "e1" },
      ),
    );
    await delay(30);
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
  }
});

test("rejects events from another channel", async () => {
  const { h, ws, thread_ts } = await setup();
  try {
    ws.deliver(
      env({ type: "message", channel: "C_OTHER", user: "Ualice", text: "x", ts: "1.1", thread_ts }, { eventId: "e2" }),
    );
    await delay(30);
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
  }
});

test("rejects replies from users not on the allow-list", async () => {
  const { h, ws, thread_ts } = await setup();
  try {
    ws.deliver(
      env({ type: "message", channel: "C_TEST", user: "Umallory", text: "x", ts: "1.1", thread_ts }, { eventId: "e3" }),
    );
    await delay(30);
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
  }
});

test("ignores the bot's own and other bots' messages (no loop)", async () => {
  const { h, ws, thread_ts } = await setup();
  try {
    // Our own bot user id.
    ws.deliver(
      env({ type: "message", channel: "C_TEST", user: "Ubot", text: "x", ts: "1.1", thread_ts }, { eventId: "e4" }),
    );
    // Another bot via bot_id.
    ws.deliver(
      env(
        { type: "message", channel: "C_TEST", user: "Ualice", bot_id: "B123", text: "x", ts: "1.2", thread_ts },
        { eventId: "e5" },
      ),
    );
    await delay(30);
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
  }
});

test("ignores message edits/deletes (subtype) and non-thread chatter", async () => {
  const { h, ws, thread_ts } = await setup();
  try {
    ws.deliver(
      env(
        { type: "message", subtype: "message_changed", channel: "C_TEST", user: "Ualice", text: "x", ts: "1.1", thread_ts },
        { eventId: "e6" },
      ),
    );
    // Top-level message with no thread_ts is not a reply to a question.
    ws.deliver(
      env({ type: "message", channel: "C_TEST", user: "Ualice", text: "hello channel", ts: "1.2" }, { eventId: "e7" }),
    );
    await delay(30);
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
  }
});

test("deduplicates repeated deliveries of the same event", async () => {
  const { h, ws, thread_ts } = await setup();
  try {
    const dup = env(
      { type: "message", channel: "C_TEST", user: "Ualice", text: "only once", ts: "1.1", thread_ts },
      { eventId: "same-id", envelope: "env-a" },
    );
    ws.deliver(dup);
    // Same event_id, different envelope (a Socket Mode retry/redelivery).
    ws.deliver({ ...dup, envelope_id: "env-b" });
    await delay(40);
    assert.equal(h.messages.length, 1);
    // Both envelopes were still acked.
    assert.deepEqual(ws.acks().sort(), ["env-a", "env-b"]);
  } finally {
    h.stop();
  }
});

test("a reply after the question TTL has expired is not delivered", async () => {
  // Drive the clock so the correlation expires between ask and reply.
  let clock = 1_000_000;
  const h = makeHarness({ settings: { ...CONFIGURED, question_ttl_minutes: 1 }, now: () => clock });
  try {
    await h.worker.ready;
    const ws = await h.waitForSocket();
    ws.deliver({ type: "hello" });
    await h.host.request("mcp.tools.call", {
      server: "channels",
      session_id: "s1",
      name: "ask",
      arguments: { question: "still there?" },
    });
    const thread_ts = h.posted[0].ts;
    clock += 2 * 60_000; // 2 minutes later, past the 1-minute TTL.
    ws.deliver(
      env({ type: "message", channel: "C_TEST", user: "Ualice", text: "too late", ts: "9.9", thread_ts }, { eventId: "eTTL" }),
    );
    await delay(30);
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
  }
});
