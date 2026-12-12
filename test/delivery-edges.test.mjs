// Adaptive delivery edge cases with mocked dependencies: no Slack, no AoE,
// no real data. Native reminders, route changes, storage failures, bursts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Adaptive, classify } from "../src/adaptive.mjs";
import { SlackAdapter } from "../src/slack/adapter.mjs";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

function setup({ pending = [], sessions = [{ id: "s1" }], storage = new Map() } = {}) {
  const clock = { t: T0 };
  const posts = [];
  const st = {
    pending,
    sessions,
    getFail: false,
    onSet: null,
  };
  const host = {
    storageGet: async (k) => {
      if (st.getFail) throw new Error("get");
      return storage.has(k) ? structuredClone(storage.get(k)) : null;
    },
    storageSet: async (k, v) => {
      await st.onSet?.(k);
      storage.set(k, structuredClone(v));
    },
    sessionsList: async () => st.sessions,
  };
  const channel = {
    teamId: "T1",
    channelId: "C1",
    isConfigured: () => true,
    onActivity() {},
    postReminder: async (r) => {
      if (r.route.team !== channel.teamId || r.route.channel !== channel.channelId) throw new Error("route");
      posts.push(r);
    },
  };
  const service = {
    config: {
      dashboardActivityWindowSeconds: 60,
      slackActivityWindowSeconds: 600,
      dashboardWaitSeconds: 120,
      blockingQuestionTimeoutSeconds: 900,
      dashboardUrl: "https://dash.example",
    },
    pending: {},
    isLive: (s) => !s.archived,
    labelFor: (_s, id) => ({ title: id, tool: "kiro", shortId: id }),
    evaluateHeld: async () => {},
  };
  const readNative = async (_p, ids) => ({ webAt: 0, pending: st.pending.filter((p) => ids.includes(p.sessionId)) });
  const timers = { setTimeout: () => ({}), clearTimeout() {} };
  const a = new Adaptive({
    host,
    channel,
    service,
    dashboard: { path: "/nonexistent/acp_events.db" },
    now: () => clock.t,
    timers,
    log() {},
    statePath: "/nonexistent/channels.json",
    readNative,
  });
  a.sync();
  return { a, clock, posts, st, channel, storage };
}

const item = (n, createdAt = T0 - 10 * MIN, sessionId = "s1") => ({ sessionId, kind: "question", nonce: `n${n}`, createdAt });

test("classify: windows expire at the timeout; the configured Slack window is honored in Auto; Leaving stays immediate", () => {
  const base = { now: T0, webWindowMs: 60_000, slackWindowMs: 600_000 };
  const auto = { mode: "auto", online: true, webAt: 0 };
  assert.equal(classify({ ...base, desk: { ...auto, webAt: T0 - 59_999 } }), "strong");
  assert.equal(classify({ ...base, desk: { ...auto, webAt: T0 - 60_000 } }), "wait");
  assert.equal(classify({ ...base, desk: null, slackAt: T0 - 599_999 }), "immediate");
  assert.equal(classify({ ...base, desk: null, slackAt: T0 - 600_000 }), "wait");
  assert.equal(classify({ ...base, desk: auto, slackAt: T0 - 599_999 }), "immediate");
  assert.equal(classify({ ...base, desk: auto, slackAt: T0 - 600_000 }), "wait");
  assert.equal(classify({ ...base, desk: { mode: "leaving", online: true, webAt: T0 } }), "immediate");
});

test("storageGet error pauses reminders instead of assuming empty", async () => {
  const storage = new Map();
  const { a, posts } = setup({ pending: [item(1)], storage });
  await a.kick();
  assert.equal(posts.length, 1);
  // Restarted worker whose state read fails: must not repost.
  const b = setup({ pending: [item(1)], storage });
  b.st.getFail = true;
  await b.a.kick();
  await b.a.kick();
  assert.equal(b.posts.length, 0);
  b.st.getFail = false;
  await b.a.kick();
  assert.equal(b.posts.length, 0, "recorded as sent once state reads back");
});

test("at most a few reminders per poll", async () => {
  const { a, posts } = setup({ pending: Array.from({ length: 10 }, (_, i) => item(i)) });
  await a.kick();
  assert.equal(posts.length, 3);
  await a.kick();
  assert.equal(posts.length, 6);
});

test("route change while storageSet is in flight drops the reminder", async () => {
  const { a, posts, st, channel } = setup({ pending: [item(1)] });
  st.onSet = async () => {
    channel.channelId = "C2";
    a.sync();
  };
  await a.kick();
  st.onSet = null;
  assert.equal(posts.length, 0);
  // The request was observed under the old route: never reminded in the new one.
  await a.kick();
  await a.kick();
  assert.equal(posts.length, 0);
  // A request that appears after the change is reminded in the new route.
  st.pending.push(item(2, T0 + 1));
  const later = T0 + 20 * MIN;
  a.now = () => later;
  await a.kick();
  assert.deepEqual(posts.map((p) => p.route.channel), ["C2"]);
});

test("route stored for another channel suppresses old requests after restart", async () => {
  const storage = new Map();
  const first = setup({ pending: [item(1, T0 - MIN)], storage });
  await first.a.kick(); // seen, not yet due
  assert.equal(first.posts.length, 0);
  const second = setup({ pending: [item(1, T0 - MIN)], storage });
  second.channel.channelId = "C2";
  second.a.sync();
  second.clock.t = T0 + 30 * MIN;
  await second.a.kick();
  assert.equal(second.posts.length, 0);
});

test("revalidates nonce and session liveness right before posting", async () => {
  const { a, posts, st } = setup({ pending: [item(1), item(2), item(3)] });
  let calls = 0;
  const orig = a.channel.postReminder;
  a.channel.postReminder = async (r) => {
    await orig(r);
    if (++calls === 1) {
      st.pending = st.pending.filter((p) => p.nonce !== "n2"); // answered during the slow post
      st.sessions = [{ id: "s1", archived: true }]; // then the session is archived
    }
  };
  await a.kick();
  assert.deepEqual(posts.map((p) => p.sessionId), ["s1"]);
  assert.equal(posts.length, 1);
});

test("more than 200 still-blocked requests: each reminded at most once, state bounded", async () => {
  const pending = Array.from({ length: 260 }, (_, i) => item(i, T0 - 30 * MIN + i));
  const { a, posts, storage } = setup({ pending });
  for (let i = 0; i < 120; i++) await a.kick();
  const keys = posts.map((p) => `${p.sessionId}:${p.waitedMinutes}`);
  assert.equal(new Set(keys).size, keys.length, "no request reminded twice");
  const saved = storage.get("native.v1");
  assert.ok(Object.keys(saved.sent).length <= 200);
  assert.ok(Object.keys(saved.seen).length <= 200);
  assert.equal(posts.length, 260, "eviction past 200 exercised");
});

test("reminder text: desktop link, no credentials, instant wording", async () => {
  const bodies = [];
  const s = new SlackAdapter({
    botToken: "xoxb-secret",
    appToken: "xapp-secret",
    teamId: "T1",
    channelId: "C1",
    allowedUserIds: ["U1"],
    fetchImpl: async (_u, init) => (bodies.push(JSON.parse(init.body)), { json: async () => ({ ok: true }) }),
  });
  s.authVerified = true;
  await s.postReminder({
    sessionId: "a b/c",
    sessionLabel: { title: "X", tool: "kiro", shortId: "ab" },
    kind: "approval",
    waitedMinutes: 0.2,
    dashboardUrl: "https://user:pw@dash.example/base/?token=t#x",
    route: { team: "T1", channel: "C1" },
  });
  const text = bodies[0].text;
  assert.match(text, /is waiting for an approval/);
  assert.doesNotMatch(text, /0 min/);
  assert.match(text, /<https:\/\/dash\.example\/base\/desktop#\/session\/a%20b%2Fc\|/);
  assert.doesNotMatch(text, /pw|token|xoxb|secret/);
  await s.postReminder({ sessionId: "s", waitedMinutes: 7, dashboardUrl: "" });
  assert.match(bodies[1].text, /has been waiting 7 min for an answer/);
  await assert.rejects(s.postReminder({ sessionId: "s", waitedMinutes: 1, route: { team: "T1", channel: "C9" } }));
  assert.equal(bodies.length, 2);
});
