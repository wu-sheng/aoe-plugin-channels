// Worker protocol / MCP-serve contract. Drives the real worker over stdio with
// a simulated host.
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

test("offers its server to structured sessions only when configured", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const servers = await h.host.request("mcp.session.servers", {
      session_id: "s1",
      agent: "claude",
      sandboxed: false,
    });
    assert.deepEqual(servers, [{ name: "channels", prefix: true }]);
  } finally {
    h.stop();
  }
});

test("offers nothing when unconfigured (fail closed)", async () => {
  const h = makeHarness({ settings: {}, env: {} });
  try {
    await h.worker.ready;
    const servers = await h.host.request("mcp.session.servers", { session_id: "s1" });
    assert.deepEqual(servers, []);
    const list = await h.host.request("mcp.servers.list", {});
    assert.deepEqual(list, []);
  } finally {
    h.stop();
  }
});

test("lists ask and reply tools with schemas", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const { tools } = await h.host.request("mcp.tools.list", { server: "channels", session_id: "s1" });
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["ask", "reply"]);
    for (const t of tools) {
      assert.equal(t.inputSchema.type, "object");
      assert.ok(Array.isArray(t.inputSchema.required));
    }
  } finally {
    h.stop();
  }
});

test("ask posts to the channel and returns a question id and end-turn instruction", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    await h.waitForSocket();
    const res = await h.host.request("mcp.tools.call", {
      server: "channels",
      session_id: "s1",
      name: "ask",
      arguments: { question: "Deploy to prod?" },
    });
    assert.equal(res.isError ?? false, false);
    const text = res.content[0].text;
    assert.match(text, /question_id=q_[0-9a-f]+/);
    assert.match(text, /END YOUR TURN/);
    // It reached Slack exactly once, in the configured channel, with the text.
    assert.equal(h.posted.length, 1);
    assert.equal(h.posted[0].channel, "C_TEST");
    assert.match(h.posted[0].text, /Deploy to prod\?/);
    assert.equal(h.posted[0].thread_ts, undefined); // a new thread root.
  } finally {
    h.stop();
  }
});

test("ask from the daemon token (no session) is refused", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const res = await h.host.request("mcp.tools.call", {
      server: "channels",
      session_id: null,
      name: "ask",
      arguments: { question: "hi" },
    });
    assert.equal(res.isError, true);
    assert.equal(h.posted.length, 0);
  } finally {
    h.stop();
  }
});

test("ask with an empty question is rejected without posting", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const res = await h.host.request("mcp.tools.call", {
      server: "channels",
      session_id: "s1",
      name: "ask",
      arguments: { question: "   " },
    });
    assert.equal(res.isError, true);
    assert.equal(h.posted.length, 0);
  } finally {
    h.stop();
  }
});

test("an unknown tool name is an error result", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const res = await h.host.request("mcp.tools.call", {
      server: "channels",
      session_id: "s1",
      name: "nope",
      arguments: {},
    });
    assert.equal(res.isError, true);
  } finally {
    h.stop();
  }
});

test("a human thread reply is delivered to the originating session", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    const ws = await h.waitForSocket();
    ws.deliver({ type: "hello" });

    await h.host.request("mcp.tools.call", {
      server: "channels",
      session_id: "s1",
      name: "ask",
      arguments: { question: "Which region?" },
    });
    const threadTs = h.posted[0].ts;

    ws.deliver({
      type: "events_api",
      envelope_id: "env-1",
      payload: {
        team_id: "T_TEST",
        event_id: "Ev1",
        event: {
          type: "message",
          channel: "C_TEST",
          user: "Ualice",
          text: "us-east-1",
          ts: "1700.1",
          thread_ts: threadTs,
        },
      },
    });
    await delay(30);

    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].session_id, "s1");
    assert.match(h.messages[0].message, /us-east-1/);
    // The envelope was acked.
    assert.deepEqual(ws.acks(), ["env-1"]);
  } finally {
    h.stop();
  }
});

test("reply is scoped to the asking session; another session cannot use it", async () => {
  const h = makeHarness({ settings: CONFIGURED });
  try {
    await h.worker.ready;
    await h.waitForSocket();
    const ask = await h.host.request("mcp.tools.call", {
      server: "channels",
      session_id: "s1",
      name: "ask",
      arguments: { question: "q" },
    });
    const qid = ask.content[0].text.match(/question_id=(q_[0-9a-f]+)/)[1];

    // s2 may not reply to s1's question.
    const foreign = await h.host.request("mcp.tools.call", {
      server: "channels",
      session_id: "s2",
      name: "reply",
      arguments: { question_id: qid, message: "sneaky" },
    });
    assert.equal(foreign.isError, true);
    assert.equal(h.posted.length, 1); // nothing extra posted.

    // s1 may.
    const own = await h.host.request("mcp.tools.call", {
      server: "channels",
      session_id: "s1",
      name: "reply",
      arguments: { question_id: qid, message: "more context" },
    });
    assert.equal(own.isError ?? false, false);
    assert.equal(h.posted.length, 2);
    assert.equal(h.posted[1].thread_ts, h.posted[0].ts); // same thread.
  } finally {
    h.stop();
  }
});
