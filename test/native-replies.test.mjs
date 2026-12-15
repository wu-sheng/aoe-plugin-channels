// Native approval / question cards in the bot DM (native_replies). Fake AoE
// API and card builder, fake host storage and Slack; no network, no AoE.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeReplies, fingerprint } from "../src/native-replies.mjs";
import * as nativeCard from "../src/slack/native-card.mjs";
import { Peer } from "../src/rpc.mjs";
import { startWorker } from "../src/worker.mjs";
import { loadConfig } from "../src/config.mjs";
import { FakeWebSocket, delay } from "./harness.mjs";

const KEY = "0123456789abcdef01234567";
const REF = { sessionId: "s1", nonce: "n1", kind: "approval", createdAt: 1000 };
const ROUTE = { team: "T1", channel: "D1" };
const EV = { teamId: "T1", channelId: "D1", userId: "U1" };
const LABEL = { title: "Charts", tool: "codex", shortId: "s1" };

function fakeApi({ request = { nonce: "n1", options: ["allow"] } } = {}) {
  const api = {
    request,
    loads: 0,
    resolves: [],
    outcome: "ok",
    gate: null, // a promise resolveRequest waits on (race tests)
    async loadRequest(path, ref) {
      api.loads++;
      assert.equal(path, "/db");
      return ref.nonce === "n1" && ref.sessionId === "s1" ? api.request : null;
    },
    async resolveRequest(path, ref, body, opts) {
      api.resolves.push({ ref, body, opts });
      if (api.gate) await api.gate;
      if (api.outcome instanceof Error) throw api.outcome;
      return api.outcome;
    },
  };
  const card = {
    buildCard: (ref, req, key, heading, link) => ({ text: heading, blocks: [{ type: "actions", key, link }] }),
    parseAnswer: (ref, req, key, { value, text }) =>
      value === "allow" || text === "yes" ? { decision: "allow", option_id: "allow" } : null,
  };
  return { api, card };
}

function setup({ storage = new Map(), mods = fakeApi(), keys = [KEY], cfg = {}, ch = {} } = {}) {
  const posts = [];
  const updates = [];
  const dms = [];
  const host = {
    storage,
    failSet: false,
    sessions: [{ id: "s1" }],
    async storageGet(k) {
      return storage.has(k) ? structuredClone(storage.get(k)) : null;
    },
    async storageSet(k, v) {
      if (host.failSet) throw new Error("x");
      storage.set(k, structuredClone(v));
    },
    async sessionsList() {
      return host.sessions;
    },
  };
  const channel = {
    teamId: "T1",
    channelId: "D1",
    allowedUsers: new Set(["U1"]),
    authVerified: true,
    connected: true,
    postFail: false,
    isConfigured: () => true,
    async postNative(m) {
      posts.push(m);
      if (channel.postFail) throw new Error("timeout");
      return { threadRef: `17.${posts.length}` };
    },
    async updateNative(m) {
      updates.push(m);
    },
    async postDM(m) {
      dms.push(m);
      return { threadRef: m.threadRef };
    },
    ...ch,
  };
  const noted = [];
  const service = {
    config: { nativeReplies: true, nativeRepliesPort: 8123, dashboardUrl: "https://dash.example", ...cfg },
    isLive: (s) => !!s && !s.archived,
    adaptive: { noteSlack: (t) => noted.push(t) },
  };
  const q = [...keys];
  const nr = new NativeReplies({
    host, channel, service, dashboard: { path: "/db" }, now: () => 5000, modules: mods, newKey: () => q.shift() ?? KEY,
  });
  return { nr, host, channel, service, mods, posts, updates, dms, noted, storage };
}

const click = (s, extra = {}) => s.nr.handleAction({ ...EV, threadRef: "17.1", key: KEY, value: "allow", ...extra });
const cards = (s) => s.storage.get("native-cards.v1").cards;

test("enabled only for an opted-in, verified, connected single-user private DM", () => {
  assert.equal(setup().nr.enabled(), true);
  assert.equal(setup({ cfg: { nativeReplies: false } }).nr.enabled(), false);
  assert.equal(setup({ ch: { channelId: "C1" } }).nr.enabled(), false);
  assert.equal(setup({ ch: { allowedUsers: new Set(["U1", "U2"]) } }).nr.enabled(), false);
  assert.equal(setup({ ch: { connected: false } }).nr.enabled(), false);
  assert.equal(setup({ ch: { authVerified: false } }).nr.enabled(), false);
  assert.equal(setup({ ch: { postNative: undefined } }).nr.enabled(), false);
});

test("post stores only ref, key, routing and a hash; click resolves once and clears the card", async () => {
  const s = setup();
  s.mods.api.request = { nonce: "n1", options: ["allow"], secret_args: "rm -rf TOPSECRET" };
  assert.equal(await s.nr.post(REF, LABEL, ROUTE), "posted");
  assert.equal(s.posts.length, 1);
  assert.match(s.posts[0].text, /Charts.*codex.*an approval/);
  assert.equal(s.posts[0].blocks[0].link, "https://dash.example/desktop#/session/s1");
  const raw = JSON.stringify([...s.storage]);
  assert.doesNotMatch(raw, /TOPSECRET|Charts|allow/);
  assert.deepEqual(Object.keys(cards(s)), [KEY]);
  assert.equal(cards(s)[KEY].st, "open");
  assert.equal(cards(s)[KEY].h, fingerprint(s.mods.api.request));

  await click(s);
  assert.equal(s.mods.api.resolves.length, 1);
  assert.deepEqual(s.mods.api.resolves[0].opts, { port: 8123 });
  assert.deepEqual(s.mods.api.resolves[0].ref, REF);
  assert.equal(s.updates.length, 1);
  assert.match(s.updates[0].text, /Answered/);
  assert.equal(s.updates[0].threadRef, "17.1");
  assert.equal(cards(s)[KEY].st, "done");
  assert.equal(s.noted.length, 1); // a click counts as Slack activity

  await click(s); // replay: nothing resolved again
  assert.equal(s.mods.api.resolves.length, 1);
  assert.match(s.dms.at(-1).text, /already answered/);
});

test("concurrent double click resolves exactly once", async () => {
  const s = setup();
  await s.nr.post(REF, LABEL, ROUTE);
  let release;
  s.mods.api.gate = new Promise((r) => (release = r));
  const a = click(s);
  const b = click(s);
  await delay(20);
  release();
  await Promise.all([a, b]);
  assert.equal(s.mods.api.resolves.length, 1);
  assert.equal(s.updates.length, 1);
});

test("worker restart mid-resolve: the reserved card is never answered again", async () => {
  const storage = new Map();
  const s1 = setup({ storage });
  await s1.nr.post(REF, LABEL, ROUTE);
  s1.mods.api.gate = new Promise(() => {}); // the old worker never finishes
  void click(s1);
  await delay(20);
  assert.equal(cards(s1)[KEY].st, "busy");
  const s2 = setup({ storage }); // new worker over the same storage
  await click(s2);
  assert.equal(s2.mods.api.resolves.length, 0);
  assert.match(s2.dms.at(-1).text, /already answered/);
});

test("uncertain AoE outcome is not retried; invalid reopens the card", async () => {
  const s = setup();
  await s.nr.post(REF, LABEL, ROUTE);
  s.mods.api.outcome = "invalid";
  await click(s);
  assert.equal(cards(s)[KEY].st, "open");
  assert.match(s.dms.at(-1).text, /does not fit/);
  assert.equal(s.updates.length, 0);
  s.mods.api.outcome = new Error("ECONNRESET secret");
  await click(s);
  assert.equal(cards(s)[KEY].st, "done");
  assert.match(s.updates.at(-1).text, /did not confirm/);
  await click(s);
  assert.equal(s.mods.api.resolves.length, 2);
  const t = setup({ keys: ["aaaaaaaaaaaaaaaaaaaaaaaa"] });
  t.mods.api.outcome = "weird";
  await t.nr.post(REF, LABEL, ROUTE);
  await click(t, { key: "aaaaaaaaaaaaaaaaaaaaaaaa" });
  assert.match(t.updates.at(-1).text, /did not confirm/);
});

test("stale: changed fingerprint, resolved request or gone session updates the card without resolving", async () => {
  for (const mutate of [
    (s) => (s.mods.api.request = { nonce: "n1", options: ["allow", "other"] }),
    (s) => (s.mods.api.request = null),
    (s) => (s.host.sessions = [{ id: "s1", archived: true }]),
  ]) {
    const s = setup();
    await s.nr.post(REF, LABEL, ROUTE);
    mutate(s);
    await click(s);
    assert.equal(s.mods.api.resolves.length, 0);
    assert.match(s.updates.at(-1).text, /no longer pending/);
    assert.equal(cards(s)[KEY].st, "done");
  }
});

test("foreign, malformed or mismatched clicks are ignored", async () => {
  const s = setup();
  await s.nr.post(REF, LABEL, ROUTE);
  await click(s, { userId: "U2" });
  await click(s, { teamId: "T2" });
  await click(s, { channelId: "D2" });
  await click(s, { threadRef: "17.9" });
  await click(s, { key: "ffffffffffffffffffffffff" });
  await click(s, { key: "BAD" });
  await click(s, { value: "a b" });
  await click(s, { value: "deny" }); // matches the card but parseAnswer rejects it
  assert.equal(s.mods.api.resolves.length, 0);
  assert.equal(s.updates.length, 0);
  assert.equal(s.dms.length, 1);
  assert.match(s.dms[0].text, /does not fit/);
  s.channel.connected = false; // disabled now: fail closed
  await click(s);
  s.channel.connected = true;
  s.service.config.nativeReplies = false;
  await click(s);
  assert.equal(s.mods.api.resolves.length, 0);
});

test("reservation write failure resolves nothing", async () => {
  const s = setup();
  await s.nr.post(REF, LABEL, ROUTE);
  s.host.failSet = true;
  await click(s);
  assert.equal(s.mods.api.resolves.length, 0);
  assert.match(s.dms.at(-1).text, /could not check/);
});

test("typed thread reply answers the card; other threads fall through", async () => {
  const s = setup();
  await s.nr.post(REF, LABEL, ROUTE);
  assert.equal(await s.nr.handleThread({ ...EV, threadRef: "99.1", text: "yes" }), false);
  assert.equal(await s.nr.handleThread({ ...EV, threadRef: "17.1", text: "maybe" }), true);
  assert.equal(s.mods.api.resolves.length, 0);
  assert.match(s.dms.at(-1).text, /does not fit/);
  assert.equal(await s.nr.handleThread({ ...EV, userId: "U2", threadRef: "17.1", text: "yes" }), false);
  assert.equal(await s.nr.handleThread({ ...EV, threadRef: "17.1", text: "yes" }), true);
  assert.equal(s.mods.api.resolves.length, 1);
  assert.deepEqual(s.mods.api.resolves[0].body, { decision: "allow", option_id: "allow" });
  assert.equal(await s.nr.handleThread({ ...EV, threadRef: "17.1", text: "yes" }), true);
  assert.equal(s.mods.api.resolves.length, 1);
});

test("post: fallback when ineligible, uncertain on a Slack error (never re-posted)", async () => {
  const s = setup();
  assert.equal(await s.nr.post({ ...REF, nonce: "gone" }, LABEL, ROUTE), "fallback");
  assert.equal(await s.nr.post(REF, LABEL, { team: "T1", channel: "D9" }), "fallback");
  s.mods.card.buildCard = () => null; // unsupported request shape
  assert.equal(await s.nr.post(REF, LABEL, ROUTE), "fallback");
  assert.equal(s.posts.length, 0);
  const t = setup();
  t.host.failSet = true; // cannot reserve: nothing posted
  assert.equal(await t.nr.post(REF, LABEL, ROUTE), "fallback");
  assert.equal(t.posts.length, 0);
  const u = setup();
  u.channel.postFail = true;
  assert.equal(await u.nr.post(REF, LABEL, ROUTE), "uncertain");
  assert.equal(u.posts.length, 1);
  assert.deepEqual(cards(u), {});
});

test("state stays bounded under 60k bytes", async () => {
  const keys = Array.from({ length: 80 }, (_, i) => i.toString(16).padStart(24, "a"));
  const s = setup({ keys });
  for (let i = 0; i < 80; i++) await s.nr.post(REF, LABEL, ROUTE);
  assert.ok(Object.keys(cards(s)).length <= 40);
  assert.ok(Buffer.byteLength(JSON.stringify(s.storage.get("native-cards.v1"))) < 60_000);
  s.storage.set("native-cards.v1", { cards: { [KEY]: { bogus: 1 }, nothex: {} } });
  const r = setup({ storage: s.storage });
  await click(r);
  assert.equal(r.mods.api.resolves.length, 0);
});

test("config: native_replies needs an explicit true; port defaults to 8080", async () => {
  const cfg = async (v) =>
    loadConfig({ configGet: async (k) => ({ value: v[k] ?? null }) }, { loadCredentials: () => ({}) });
  assert.equal((await cfg({})).nativeReplies, false);
  assert.equal((await cfg({ native_replies: "true" })).nativeReplies, false);
  assert.equal((await cfg({ native_replies: true })).nativeReplies, true);
  assert.equal((await cfg({})).nativeRepliesPort, 8080);
  assert.equal((await cfg({ native_replies_port: 9000 })).nativeRepliesPort, 9000);
  assert.equal((await cfg({ native_replies_port: 70000 })).nativeRepliesPort, 8080);
  assert.equal((await cfg({ native_replies_port: true })).nativeRepliesPort, 8080);
});

// ---- End to end through the worker: adaptive reminder -> card -> click / typed reply. ----

const T0 = 1_700_000_000_000;
const SETTINGS = {
  team_id: "T1",
  channel_id: "D1",
  allowed_user_ids: ["U1"],
  dashboard_wait_seconds: 120,
  dashboard_activity_window_seconds: 1800,
  native_replies: true,
};

async function worker({ settings = SETTINGS, postError = null, form = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aoe-ch-native-"));
  const presencePath = join(dir, "channels.json");
  writeFileSync(presencePath, JSON.stringify({ mode: "leaving", online: true, webAt: 0, updatedAt: T0 }));
  const mods = form ? { ...fakeApi({ request: form }), card: nativeCard } : fakeApi();
  mods.api.loadRequest = async (path, ref) => (mods.api.loads++, ref.nonce === "n1" ? mods.api.request : null);
  const pending = [{ sessionId: "s1", kind: form ? "question" : "approval", nonce: "n1", createdAt: T0 - 1000 }];
  const readNative = async (p, ids) => ({ webAt: 0, pending: pending.filter((x) => ids.includes(x.sessionId)) });
  const posted = [];
  const updated = [];
  const messages = [];
  const sockets = [];
  let ts = 100;
  const fetchImpl = async (url, opts = {}) => {
    const m = String(url).split("/").pop();
    const body = opts.body ? JSON.parse(opts.body) : {};
    const json = (o) => ({ json: async () => o });
    if (m === "auth.test") return json({ ok: true, user_id: "Ubot", team_id: "T1" });
    if (m === "apps.connections.open") return json({ ok: true, url: "ws://fake" });
    if (m === "chat.postMessage") {
      posted.push(body);
      if (body.blocks && postError) return json({ ok: false, error: postError });
      return json({ ok: true, ts: `${ts++}.000100` });
    }
    if (m === "chat.update") return updated.push(body), json({ ok: true });
    return json({ ok: false, error: "unknown" });
  };
  const a = new PassThrough();
  const b = new PassThrough();
  const timers = { setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 20)), clearTimeout };
  const w = startWorker({
    input: a, output: b, env: { XDG_CONFIG_HOME: dir }, fetchImpl, now: () => T0, timers, presencePath, readNative,
    nativeModules: mods, loadCredentials: () => ({ botToken: "xoxb-t", appToken: "xapp-t" }), log: () => {},
    wsFactory: (u) => {
      const ws = new FakeWebSocket(u);
      sockets.push(ws);
      return ws;
    },
  });
  const host = new Peer({ input: b, output: a, log: () => {} });
  const storage = new Map();
  host.onRequest("config.get", ({ key }) => ({ value: settings[key] ?? null }));
  host.onRequest("sessions.list", () => ({ sessions: [{ id: "s1", title: "Charts", tool: "codex" }] }));
  host.onRequest("plugin.storage.get", ({ key }) => ({ value: storage.get(key) ?? null }));
  host.onRequest("plugin.storage.set", ({ key, value }) => (storage.set(key, structuredClone(value)), {}));
  host.onRequest("sessions.message.send", (p) => (messages.push(p), { disposition: "sent" }));
  await w.ready;
  while (!sockets.length) await delay(5);
  await delay(10);
  sockets[0].deliver({ type: "hello" });
  await delay(150);
  const stop = () => {
    w.shutdown();
    host.rl.close();
    a.end();
    b.end();
    rmSync(dir, { recursive: true, force: true });
  };
  return { w, ws: sockets[0], mods, posted, updated, messages, storage, pending, stop };
}

const cardPost = (posted) => posted.find((p) => Array.isArray(p.blocks));

test("e2e: three Claude questions with Other fields submit together, once, from the original DM", async (t) => {
  const questions = ["Chart", "Theme", "Period"].flatMap((title, i) => [
    {
      field_key: `question_${i}`, title, description: `Choose a ${title}`, required: false, kind: "single_select",
      options: [{ label: "First", value: `first_${i}` }, { label: "Second", value: `second_${i}` }],
    },
    { field_key: `question_${i}_custom`, title: "Other", kind: "free_text", required: false, options: [] },
  ]);
  const s = await worker({ form: { nonce: "n1", message: "Please answer the following questions.", questions } });
  t.after(s.stop);
  const card = cardPost(s.posted);
  assert.match(card.text, /^1\. Chart .*1\) First .*2\) Second/);
  assert.match(card.text, /Theme.*First.*Second/);
  assert.match(card.text, /Period.*First.*Second/);
  assert.doesNotMatch(JSON.stringify(card), /first_0|second_1/);
  const menus = card.blocks.filter((b) => b.accessory);
  assert.deepEqual(menus.map((m) => m.accessory.type), Array(3).fill("static_select"));
  for (const [i, title] of ["Chart", "Theme", "Period"].entries()) {
    assert.ok(menus[i].text.text.includes(`Choose a ${title}`));
    assert.deepEqual(menus[i].accessory.options.map((o) => o.text.text), ["1. First", "2. Second"]);
  }
  const submit = card.blocks.find((b) => b.type === "actions").elements[0];
  assert.equal(submit.text.text, "Submit answers");
  const values = Object.fromEntries(menus.map(({ block_id, accessory: a }, i) => [
    block_id, { [a.action_id]: { type: a.type, selected_option: a.options[i % 2] } },
  ]));
  let seq = 0;
  const send = (action, state, user = "U1") => s.ws.deliver({
    type: "interactive", envelope_id: `multi${++seq}`,
    payload: {
      type: "block_actions", team: { id: "T1" }, user: { id: user }, channel: { id: "D1" },
      container: { type: "message", channel_id: "D1", message_ts: "100.000100" },
      message: { ts: "100.000100", user: "Ubot" },
      actions: [action], state: { values: state },
    },
  });
  send(menus[0].accessory, values);
  send(submit, values, "U2");
  send(submit, {});
  await delay(50);
  assert.equal(s.mods.api.resolves.length, 0);
  assert.equal(s.posted.length, 2);
  assert.match(s.posted[1].text, /Check each menu/);
  send(submit, values);
  send(submit, values);
  await delay(100);
  assert.deepEqual(s.mods.api.resolves.map((r) => r.body), [
    { action: "accept", answers: { question_0: "first_0", question_1: "second_1", question_2: "first_2" } },
  ]);
  assert.equal(s.updated.length, 1);
  assert.equal(s.messages.length, 0);
  assert.doesNotMatch(JSON.stringify(s.storage.get("native-cards.v1")), /first_0|second_1|Period/);
});

test("e2e: a due approval becomes one card; a click resolves it and clears the buttons", async () => {
  const s = await worker();
  try {
    const card = cardPost(s.posted);
    assert.ok(card, "card posted");
    assert.equal(s.posted.length, 1); // no plain reminder as well
    const key = card.blocks[0].key;
    let n = 0;
    const act = (extra = {}) =>
      s.ws.deliver({
        type: "interactive",
        envelope_id: `e${++n}`,
        payload: {
          type: "block_actions",
          team: { id: "T1" },
          user: { id: "U1", team_id: "T1" },
          channel: { id: "D1" },
          container: { type: "message", channel_id: "D1", message_ts: "100.000100" },
          message: { ts: "100.000100", user: "Ubot" },
          actions: [{ type: "button", action_id: `native:${key}:0`, value: "allow" }],
          ...extra,
        },
      });
    act({ user: { id: "U2", team_id: "T1" } });
    await delay(50);
    assert.equal(s.mods.api.resolves.length, 0);
    act();
    act(); // redelivery
    await delay(100);
    assert.equal(s.mods.api.resolves.length, 1);
    assert.equal(s.updated.length, 1);
    assert.equal(s.updated[0].ts, "100.000100");
    await delay(100); // more polls: the reminder is not repeated
    assert.equal(s.posted.filter((p) => p.blocks).length, 1);
  } finally {
    s.stop();
  }
});

test("e2e: a typed reply in the card thread answers it and never reaches the session", async () => {
  const s = await worker();
  try {
    assert.ok(cardPost(s.posted));
    s.ws.deliver({
      type: "events_api",
      envelope_id: "m1",
      payload: {
        team_id: "T1",
        event_id: "Ev1",
        event: { type: "message", channel: "D1", user: "U1", text: "yes", ts: "1700000000.000200", thread_ts: "100.000100" },
      },
    });
    await delay(100);
    assert.equal(s.mods.api.resolves.length, 1);
    assert.equal(s.messages.length, 0);
    assert.equal(s.updated.length, 1);
  } finally {
    s.stop();
  }
});

test("e2e: a Slack error on the card post sends no plain reminder", async () => {
  const s = await worker({ postError: "ratelimited" });
  try {
    await delay(100);
    assert.equal(s.posted.length, 1);
    assert.ok(s.posted[0].blocks);
  } finally {
    s.stop();
  }
});

test("e2e: disabled or multi-user falls back to the plain reminder", async () => {
  for (const settings of [
    { ...SETTINGS, native_replies: false },
    { ...SETTINGS, allowed_user_ids: ["U1", "U2"] },
  ]) {
    const s = await worker({ settings });
    try {
      assert.equal(s.posted.length, 1);
      assert.equal(s.posted[0].blocks, undefined);
      assert.match(s.posted[0].text, /waiting/);
      assert.equal(s.mods.api.loads, 0);
    } finally {
      s.stop();
    }
  }
});
