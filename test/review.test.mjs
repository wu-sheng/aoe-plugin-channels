// Tests for the consolidated-review fixes: session labelling, team+channel
// binding / reconfiguration, dedup only after correlation, the reply
// instruction in the injected message, and auth-gated posting.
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

function reply(ws, { channel = "C_TEST", thread_ts, user = "Ualice", text, eventId }) {
  ws.deliver({
    type: "events_api",
    envelope_id: `env-${eventId}`,
    payload: {
      team_id: "T_TEST",
      event_id: eventId,
      event: { type: "message", channel, user, text, ts: `${eventId}.0`, thread_ts },
    },
  });
}

async function ask(h, session, question) {
  const res = await h.host.request("mcp.tools.call", {
    server: "channels",
    session_id: session,
    name: "ask",
    arguments: { question },
  });
  return res;
}

test("labels the Slack root message with session title, tool and a short unique id", async () => {
  const sessions = [
    { id: "sess-123456789", title: "Fix the build", tool: "codex" },
    { id: "sess-999000000", title: "Other work", tool: "claude" },
  ];
  const h = makeHarness({ settings: CONFIGURED, sessions });
  try {
    await h.worker.ready;
    await h.waitForSocket();
    await ask(h, "sess-123456789", "Deploy?");
    const text = h.posted[0].text;
    assert.match(text, /Fix the build/);
    assert.match(text, /codex/);
    assert.match(text, /sess-1/); // shortest prefix unique vs sess-9…
    assert.doesNotMatch(text, /sess-123456789/); // not the full opaque id
  } finally {
    h.stop();
  }
});

test("escapes an untrusted session title so it cannot inject mentions", async () => {
  const sessions = [{ id: "s1", title: "ping <!channel> now", tool: "codex" }];
  const h = makeHarness({ settings: CONFIGURED, sessions });
  try {
    await h.worker.ready;
    await h.waitForSocket();
    await ask(h, "s1", "hi");
    const text = h.posted[0].text;
    assert.doesNotMatch(text, /<!channel>/);
    assert.match(text, /&lt;!channel&gt;/);
  } finally {
    h.stop();
  }
});

test("the injected reply carries the question id and a reply-tool instruction", async () => {
  const h = makeHarness({ settings: CONFIGURED, sessions: [{ id: "s1", title: "T", tool: "codex" }] });
  try {
    await h.worker.ready;
    const ws = await h.waitForSocket();
    ws.deliver({ type: "hello" });
    const res = await ask(h, "s1", "q");
    const qid = res.content[0].text.match(/question_id=(q_[0-9a-f]+)/)[1];
    reply(ws, { thread_ts: h.posted[0].ts, text: "the answer", eventId: "e1" });
    await delay(30);
    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].message, /the answer/);
    assert.match(h.messages[0].message, new RegExp(qid));
    assert.match(h.messages[0].message, /call the `reply` tool/);
  } finally {
    h.stop();
  }
});

test("reconfiguring the channel refuses a reply to the old thread and never leaks it", async () => {
  const h = makeHarness({ settings: CONFIGURED, sessions: [{ id: "s1", title: "T", tool: "codex" }] });
  try {
    await h.worker.ready;
    const ws = await h.waitForSocket();
    ws.deliver({ type: "hello" });
    const res = await ask(h, "s1", "q");
    const qid = res.content[0].text.match(/question_id=(q_[0-9a-f]+)/)[1];
    const oldThread = h.posted[0].ts;

    await h.reconfigure({ channel_id: "C_NEW" });

    // The agent cannot reply into the old channel's thread any more.
    const replyRes = await h.host.request("mcp.tools.call", {
      server: "channels",
      session_id: "s1",
      name: "reply",
      arguments: { question_id: qid, message: "late follow-up" },
    });
    assert.equal(replyRes.isError, true);

    // An inbound event in the OLD channel is dropped (wrong channel now).
    reply(ws, { channel: "C_TEST", thread_ts: oldThread, text: "old channel", eventId: "eo" });
    // An inbound event in the NEW channel with the old thread ref does not match
    // the record (it was bound to the old channel), so it is not forwarded.
    reply(ws, { channel: "C_NEW", thread_ts: oldThread, text: "new channel", eventId: "en" });
    await delay(40);
    assert.equal(h.messages.length, 0);
  } finally {
    h.stop();
  }
});

test("dedup is applied only after correlation, so uncorrelated noise cannot block a real reply", async () => {
  const h = makeHarness({ settings: CONFIGURED, sessions: [{ id: "s1", title: "T", tool: "codex" }] });
  try {
    await h.worker.ready;
    const ws = await h.waitForSocket();
    ws.deliver({ type: "hello" });

    // An uncorrelated event (unknown thread) must NOT consume its event id.
    reply(ws, { thread_ts: "0000.0000", text: "orphan", eventId: "shared" });
    await delay(20);
    assert.equal(h.messages.length, 0);

    // Now a real question, answered with the SAME event id: it is delivered,
    // proving the id was not marked seen by the uncorrelated event.
    await ask(h, "s1", "q");
    reply(ws, { thread_ts: h.posted[0].ts, text: "real answer", eventId: "shared" });
    await delay(30);
    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].message, /real answer/);

    // A genuine duplicate of the correlated event is dropped.
    reply(ws, { thread_ts: h.posted[0].ts, text: "real answer", eventId: "shared" });
    await delay(30);
    assert.equal(h.messages.length, 1);
  } finally {
    h.stop();
  }
});

test("an auth failure cannot post and opens no socket", async () => {
  const h = makeHarness({ settings: CONFIGURED, authOk: false });
  try {
    await h.worker.ready;
    const res = await ask(h, "s1", "q");
    assert.equal(res.isError, true);
    assert.equal(h.posted.length, 0);
    assert.equal(h.sockets.length, 0);
  } finally {
    h.stop();
  }
});

test("a bot token in the wrong workspace cannot post", async () => {
  const h = makeHarness({ settings: CONFIGURED, authTeam: "T_OTHER" });
  try {
    await h.worker.ready;
    const res = await ask(h, "s1", "q");
    assert.equal(res.isError, true);
    assert.equal(h.posted.length, 0);
    assert.equal(h.sockets.length, 0);
  } finally {
    h.stop();
  }
});

test("posting uses the stored channel and disables link/media unfurling", async () => {
  const h = makeHarness({ settings: CONFIGURED, sessions: [{ id: "s1", title: "T", tool: "codex" }] });
  try {
    await h.worker.ready;
    await h.waitForSocket();
    await ask(h, "s1", "check https://example.com");
    assert.equal(h.posted[0].channel, "C_TEST");
    assert.equal(h.posted[0].unfurl_links, false);
    assert.equal(h.posted[0].unfurl_media, false);
  } finally {
    h.stop();
  }
});
