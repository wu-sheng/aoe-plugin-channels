// Native card Slack plumbing: interactive envelopes are acked before dispatch,
// only a single valid button click on our own top-level DM card by the one
// allowed human reaches onNativeAction, and postNative/updateNative are
// route-guarded. Offline: fake Slack web API and a hand-driven WebSocket.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SlackAdapter } from "../src/slack/adapter.mjs";
import { FakeWebSocket, delay } from "./harness.mjs";

const TEAM = "T0123ABCD";
const DM = "D0123ABCD";
const USER = "U0123ABCD";
const BOT = "Ubot";
const BOT_ID = "B0123ABCD";
const KEY = "0123456789abcdef01234567";
const CARD_TS = "1765580000.000100";

function setup({ allowed = [USER], channelId = DM, team = TEAM } = {}) {
  const calls = [];
  const sockets = [];
  const fetchImpl = async (url, opts = {}) => {
    const method = String(url).split("/").pop();
    const body = opts.body ? JSON.parse(opts.body) : {};
    calls.push({ method, body });
    const json = (o) => ({ json: async () => o });
    if (method === "auth.test") return json({ ok: true, team_id: team, user_id: BOT, bot_id: BOT_ID });
    if (method === "apps.connections.open") return json({ ok: true, url: "ws://fake.local/link" });
    if (method === "chat.postMessage") return json({ ok: true, ts: CARD_TS, channel: body.channel });
    if (method === "chat.update") return body.ts === "1.1" ? json({ ok: false, error: "message_not_found" }) : json({ ok: true });
    return json({ ok: false, error: "unknown_method" });
  };
  const adapter = new SlackAdapter({
    botToken: "xoxb-test",
    appToken: "xapp-test",
    teamId: TEAM,
    channelId,
    allowedUserIds: allowed,
    fetchImpl,
    wsFactory: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
    log: () => {},
  });
  const actions = [];
  const replies = [];
  const activity = [];
  adapter.onNativeAction((e) => actions.push(e));
  adapter.onHumanReply((e) => replies.push(e));
  adapter.onActivity((t) => activity.push(t));
  return { adapter, calls, sockets, actions, replies, activity };
}

async function connect(t) {
  assert.equal(await t.adapter.start(), true);
  while (t.sockets.length === 0) await delay(5);
  const ws = t.sockets.at(-1);
  await delay(5);
  ws.deliver({ type: "hello" });
  assert.equal(t.adapter.connected, true);
  return ws;
}

function click(over = {}) {
  const p = {
    type: "block_actions",
    team: { id: TEAM },
    user: { id: USER, team_id: TEAM },
    api_app_id: "A0123ABCD",
    container: { type: "message", message_ts: CARD_TS, channel_id: DM, is_ephemeral: false },
    channel: { id: DM },
    message: { type: "message", user: BOT, bot_id: BOT_ID, ts: CARD_TS, text: "card" },
    response_url: "https://hooks.slack.com/actions/evil",
    actions: [{ type: "button", action_id: `native:${KEY}:0`, block_id: "b", value: "allow_once", action_ts: "1.2" }],
    ...over,
  };
  return p;
}

let env = 0;
function interactive(ws, payload) {
  const id = `env-int-${++env}`;
  ws.deliver({ type: "interactive", envelope_id: id, accepts_response_payload: false, payload });
  return id;
}

test("acks an interactive envelope before dispatching a valid click", async () => {
  const t = setup();
  const ws = await connect(t);
  let ackedFirst = null;
  const id = "env-first";
  t.adapter.onNativeAction((e) => {
    ackedFirst = ws.acks().includes(id);
    t.actions.push(e);
  });
  ws.deliver({ type: "interactive", envelope_id: id, payload: click() });
  assert.equal(ackedFirst, true);
  assert.deepEqual(t.actions, [{ teamId: TEAM, channelId: DM, userId: USER, threadRef: CARD_TS, key: KEY, value: "allow_once" }]);
  assert.equal(t.replies.length, 0, "never routed to ordinary conversation");
  assert.equal(t.activity.length, 0, "controller handles activity for buttons");
  assert.ok(!t.calls.some((c) => String(c.body?.url || "").includes("hooks")), "response_url never used");
  t.adapter.stop();
});

test("drops every malformed or foreign click, but still acks it", async () => {
  const t = setup();
  const ws = await connect(t);
  const btn = (a) => ({ actions: [{ type: "button", action_id: `native:${KEY}:0`, value: "allow_once", ...a }] });
  const bad = [
    { type: "view_submission" },
    { team: { id: "T_OTHER" } },
    { user: { id: "U_OTHER", team_id: TEAM } },
    { user: { id: USER, team_id: "T_OTHER" } },
    { user: { id: BOT, team_id: TEAM } },
    { channel: { id: "D_OTHER" }, container: { type: "message", message_ts: CARD_TS, channel_id: "D_OTHER" } },
    { channel: { id: "D_OTHER" } },
    { container: { type: "view", view_id: "V1" } },
    { container: { type: "message", message_ts: CARD_TS, channel_id: DM, is_ephemeral: true } },
    { container: { type: "message", message_ts: "9.9", channel_id: DM } },
    { message: { user: USER, ts: CARD_TS } },
    { message: { user: BOT, bot_id: "B_OTHER", ts: CARD_TS } },
    { message: { user: BOT, bot_id: BOT_ID, ts: CARD_TS, thread_ts: "1765570000.000100" } },
    { message: undefined },
    { is_enterprise_install: true },
    { view: { id: "V1" } },
    { actions: [] },
    { actions: [click().actions[0], click().actions[0]] },
    btn({ type: "static_select" }),
    btn({ action_id: `other:${KEY}:0` }),
    btn({ action_id: `native:${KEY.toUpperCase()}:0` }),
    btn({ action_id: `native:${KEY}0:0` }),
    btn({ action_id: `native:${KEY}:01` }),
    btn({ action_id: `native:${KEY}:x` }),
    btn({ value: "has space" }),
    btn({ value: "x".repeat(65) }),
    btn({ value: undefined }),
  ];
  const ids = bad.map((over) => interactive(ws, click(over)));
  ws.deliver({ type: "interactive", envelope_id: "env-null", payload: null });
  assert.deepEqual(t.actions, []);
  assert.deepEqual(t.replies, []);
  for (const id of [...ids, "env-null"]) assert.ok(ws.acks().includes(id), `acked ${id}`);
  t.adapter.stop();
});

test("requires exactly one allowed user and a DM route", async () => {
  for (const opts of [{ allowed: [USER, "U_TWO"] }, { channelId: "C0123ABCD" }]) {
    const t = setup(opts);
    const ws = await connect(t);
    const channel = opts.channelId || DM;
    interactive(ws, click({ channel: { id: channel }, container: { type: "message", message_ts: CARD_TS, channel_id: channel } }));
    assert.deepEqual(t.actions, []);
    await assert.rejects(t.adapter.postNative({ teamId: TEAM, channelId: channel, userId: USER, text: "x", blocks: [{}] }));
    await assert.rejects(t.adapter.updateNative({ teamId: TEAM, channelId: channel, userId: USER, threadRef: CARD_TS, text: "x" }));
    assert.ok(!t.calls.some((c) => c.method === "chat.postMessage" || c.method === "chat.update"));
    t.adapter.stop();
  }
});

test("ignores clicks on a superseded or disconnected socket", async () => {
  const t = setup();
  const ws = await connect(t);
  ws.close(); // adapter schedules a reconnect; this socket is stale now
  interactive(ws, click());
  assert.deepEqual(t.actions, []);
  t.adapter.stop();
  interactive(ws, click());
  assert.deepEqual(t.actions, []);
});

test("a rejecting action handler is contained", async () => {
  const t = setup();
  const ws = await connect(t);
  t.adapter.onNativeAction(async () => {
    throw new Error("boom");
  });
  interactive(ws, click());
  t.adapter.onNativeAction(() => {
    throw new Error("boom");
  });
  interactive(ws, click());
  await delay(5);
  t.adapter.stop();
});

test("postNative posts the card top-level without unfurls; updateNative clears buttons", async () => {
  const t = setup();
  await connect(t);
  const blocks = [{ type: "actions", elements: [{ type: "button", action_id: `native:${KEY}:0`, value: "allow_once" }] }];
  const route = { teamId: TEAM, channelId: DM, userId: USER };
  assert.deepEqual(await t.adapter.postNative({ ...route, text: "Approve?", blocks }), { threadRef: CARD_TS });
  const post = t.calls.find((c) => c.method === "chat.postMessage").body;
  assert.deepEqual(post, { channel: DM, text: "Approve?", blocks, mrkdwn: false, parse: "none", unfurl_links: false, unfurl_media: false });

  await t.adapter.updateNative({ ...route, threadRef: CARD_TS, text: "Approved <!here> & done" });
  const upd = t.calls.find((c) => c.method === "chat.update").body;
  assert.equal(upd.channel, DM);
  assert.equal(upd.ts, CARD_TS);
  assert.equal(upd.text, "Approved &lt;!here&gt; &amp; done");
  assert.deepEqual(upd.blocks, [{ type: "section", text: { type: "mrkdwn", text: upd.text } }]);

  await assert.rejects(t.adapter.updateNative({ ...route, threadRef: "1.1", text: "x" }), /chat\.update/);
  await assert.rejects(t.adapter.updateNative({ ...route, threadRef: "not-a-ts", text: "x" }));
  await assert.rejects(t.adapter.postNative({ ...route, text: "", blocks }));
  await assert.rejects(t.adapter.postNative({ ...route, text: "x", blocks: [] }));
  for (const bad of [{ userId: "U_OTHER" }, { teamId: "T_OTHER" }, { channelId: "D_OTHER" }]) {
    await assert.rejects(t.adapter.postNative({ ...route, ...bad, text: "x", blocks }));
    await assert.rejects(t.adapter.updateNative({ ...route, ...bad, threadRef: CARD_TS, text: "x" }));
  }
  const long = await t.adapter.updateNative({ ...route, threadRef: CARD_TS, text: "&".repeat(1000) });
  assert.equal(long, undefined);
  const last = t.calls.filter((c) => c.method === "chat.update").at(-1).body.text;
  assert.ok(last.length <= 2900 && /^(&amp;)+$/.test(last));
  t.adapter.stop();
  await assert.rejects(t.adapter.postNative({ ...route, text: "x", blocks }), /not verified/);
});

test("typed replies in a card thread still reach the reply handler, not onNativeAction", async () => {
  const t = setup();
  const ws = await connect(t);
  const ts = "1765580001.000200";
  ws.deliver({
    type: "events_api",
    envelope_id: "env-typed",
    payload: {
      team_id: TEAM,
      event_id: "EvTyped",
      event: { type: "message", channel: DM, channel_type: "im", user: USER, text: "option 2", ts, thread_ts: CARD_TS },
    },
  });
  ws.deliver({
    type: "events_api",
    envelope_id: "env-bot",
    payload: { team_id: TEAM, event_id: "EvBot", event: { type: "message", channel: DM, user: BOT, bot_id: BOT_ID, text: "card", ts: CARD_TS } },
  });
  assert.equal(t.replies.length, 1);
  assert.equal(t.replies[0].threadRef, CARD_TS);
  assert.equal(t.replies[0].text, "option 2");
  assert.deepEqual(t.actions, []);
  assert.ok(ws.acks().includes("env-typed"));
  t.adapter.stop();
});
