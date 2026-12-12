// Socket Mode client against a real (in-process) RFC 6455 server: proves the
// ack path, event delivery, and reconnect behaviour over an actual socket
// using the Node 22 global WebSocket.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SocketMode } from "../src/slack/socketmode.mjs";
import { startWsServer } from "./wsserver.mjs";
import { delay } from "./harness.mjs";

function client(server, onEvent, extra = {}) {
  const sm = new SocketMode({
    appToken: "xapp-test",
    baseUrl: "http://unused",
    fetchImpl: async () => ({ json: async () => ({ ok: true, url: server.url }) }),
    log: () => {},
    helloTimeoutMs: 2000,
    initialBackoffMs: 10,
    maxBackoffMs: 50,
    ...extra,
  });
  if (onEvent) sm.onEvent(onEvent);
  return sm;
}

test("acks an events_api envelope and delivers its payload", async () => {
  const acks = [];
  const server = await startWsServer((conn) => {
    conn.onMessage((text) => {
      const msg = JSON.parse(text);
      if (msg.envelope_id) acks.push(msg.envelope_id);
    });
    conn.send({ type: "hello" });
    conn.send({
      type: "events_api",
      envelope_id: "env-42",
      payload: { team_id: "T1", event_id: "E1", event: { type: "message", text: "hi" } },
    });
  });

  const events = [];
  const sm = client(server, (p) => events.push(p));
  try {
    sm.start();
    const deadline = Date.now() + 2000;
    while ((events.length === 0 || acks.length === 0) && Date.now() < deadline) await delay(10);
    assert.equal(events.length, 1);
    assert.equal(events[0].event_id, "E1");
    assert.deepEqual(acks, ["env-42"]);
  } finally {
    sm.stop();
    await server.close();
  }
});

test("reconnects after the server closes the socket", async () => {
  let connections = 0;
  const server = await startWsServer((conn) => {
    connections++;
    conn.send({ type: "hello" });
    setTimeout(() => conn.close(), 15);
  });
  const sm = client(server, null);
  try {
    sm.start();
    const deadline = Date.now() + 2000;
    while (connections < 3 && Date.now() < deadline) await delay(10);
    assert.ok(connections >= 3, `expected multiple reconnects, got ${connections}`);
  } finally {
    sm.stop();
    await server.close();
  }
});

test("reconnects when Slack sends a disconnect frame", async () => {
  let connections = 0;
  const server = await startWsServer((conn) => {
    connections++;
    conn.send({ type: "hello" });
    setTimeout(() => conn.send({ type: "disconnect", reason: "refresh_requested" }), 15);
  });
  const sm = client(server, null);
  try {
    sm.start();
    const deadline = Date.now() + 2000;
    while (connections < 2 && Date.now() < deadline) await delay(10);
    assert.ok(connections >= 2, `expected a reconnect after disconnect, got ${connections}`);
  } finally {
    sm.stop();
    await server.close();
  }
});

test("stop() halts the reconnect loop", async () => {
  let connections = 0;
  const server = await startWsServer((conn) => {
    connections++;
    conn.send({ type: "hello" });
    setTimeout(() => conn.close(), 10);
  });
  const sm = client(server, null);
  sm.start();
  await delay(60);
  sm.stop();
  const settled = connections;
  await delay(120);
  assert.equal(connections, settled, "no new connections after stop()");
  await server.close();
});
