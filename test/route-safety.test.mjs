// Route safety: a question or follow-up is only ever posted to the route
// (team + channel) it belongs to, even if settings change while an await is
// in flight (sessions.list label lookup, dashboard baseline, adaptive policy).
// Inbound DM thread replies reach only the session still linked to that exact
// thread. Several DM threads for one session all stay usable.
//
// Deterministic and offline: ChannelService over the real stores with an
// in-memory host and a fake channel adapter. The fake posts to whatever route
// it holds at call time, like the Slack adapter does, so a stale route would
// show up as a post on the new channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChannelService } from "../src/core.mjs";
import { CorrelationStore, PendingStore } from "../src/store.mjs";

const TEAM = "T_OLD";
const OLD_C = "C_OLD";
const NEW_C = "C_NEW";
const DM = "D_OLD";
const DM2 = "D_NEW";
const USER = "U_ALLOWED";
const S1 = { id: "s1-aaaa-1111", title: "Charts", tool: "codex", status: "Running" };
const S2 = { id: "s2-bbbb-2222", title: "Docs", tool: "claude", status: "Waiting" };

class FakeHost {
  constructor(sessions) {
    this.sessions = sessions;
    this.storage = new Map();
    this.messages = [];
    this.onList = null; // async hook run inside sessionsList (one shot)
  }
  async storageGet(key) {
    return this.storage.has(key) ? structuredClone(this.storage.get(key)) : null;
  }
  async storageSet(key, value) {
    this.storage.set(key, structuredClone(value));
  }
  async storageRemove(key) {
    return this.storage.delete(key);
  }
  async sessionsList() {
    const hook = this.onList;
    this.onList = null;
    if (hook) await hook();
    return this.sessions.map((s) => ({ ...s }));
  }
  async sessionMessageSend(session_id, message) {
    this.messages.push({ session_id, message });
    return { disposition: "sent", revived: false };
  }
}

class FakeChannel {
  constructor(channelId) {
    this.teamId = TEAM;
    this.channelId = channelId;
    this.allowedUsers = new Set([USER]);
    this.connected = true;
    this.posts = []; // { kind, teamId, channelId, threadRef?, text }
    this.ts = 100;
  }
  isConfigured() {
    return !!(this.teamId && this.channelId && this.allowedUsers.size);
  }
  describe() {
    return `channel ${this.channelId}`;
  }
  onHumanReply(cb) {
    this.cb = cb;
  }
  #ts() {
    return `${this.ts++}.0001`;
  }
  async postQuestion({ questionId, text }) {
    const ts = this.#ts();
    this.posts.push({ kind: "question", teamId: this.teamId, channelId: this.channelId, questionId, text, ts });
    return { threadRef: ts };
  }
  async postReply({ channelId, threadRef, text }) {
    this.posts.push({ kind: "reply", teamId: this.teamId, channelId: channelId || this.channelId, threadRef, text });
  }
  dmAllowed(e) {
    if (!e || !this.isConfigured() || !this.channelId.startsWith("D") || !this.connected) return false;
    return e.teamId === this.teamId && e.channelId === this.channelId && this.allowedUsers.has(e.userId);
  }
  async postDM({ teamId, channelId, userId, text, threadRef }) {
    if (!this.dmAllowed({ teamId, channelId, userId })) throw new Error("not allowed");
    const ts = this.#ts();
    this.posts.push({ kind: "dm", teamId, channelId, threadRef: threadRef || null, text, ts });
    return { threadRef: threadRef || ts };
  }
}

function makeService({ channelId = OLD_C, wait = 0, adaptive = null, baseline } = {}) {
  const host = new FakeHost([S1, S2]);
  const channel = new FakeChannel(channelId);
  const store = new CorrelationStore(host);
  const pending = new PendingStore(host);
  let n = 0;
  const dashboard = {
    onBaseline: null,
    async baseline() {
      const hook = this.onBaseline;
      this.onBaseline = null;
      if (hook) await hook();
      return baseline ?? 7;
    },
    async sawDashboardPrompt() {
      return false;
    },
  };
  const timers = { setTimeout: () => ({}), clearTimeout: () => {} }; // never fire on their own
  const service = new ChannelService({
    host,
    store,
    channel,
    pending,
    dashboard,
    timers,
    newId: () => `q_${(++n).toString(16).padStart(4, "0")}`,
    config: {
      questionTtlMinutes: 60,
      maxActiveQuestions: 50,
      dashboardWaitSeconds: wait,
      blockingQuestionTimeoutSeconds: 1800,
    },
  });
  if (adaptive) service.adaptive = adaptive;
  return { host, channel, store, pending, dashboard, service };
}

const call = (service, sessionId, name, args) => service.callTool({ sessionId, name, arguments: args, args });
const text = (r) => String(r?.content?.[0]?.text ?? "");
const qid = (r) => text(r).match(/question_id=(q_[0-9a-f]+)/)[1];
const tick = () => new Promise((r) => setImmediate(r));
async function settle() {
  for (let i = 0; i < 20; i++) await tick();
}

function onNew(posts) {
  return posts.filter((p) => p.channelId !== OLD_C && p.channelId !== DM);
}

// ---- outbound: independent ask ----

test("immediate ask: route change during the sessions.list label lookup posts nothing anywhere", async () => {
  const { host, channel, store, service } = makeService();
  host.onList = async () => {
    channel.channelId = NEW_C;
  };
  const r = await call(service, S1.id, "ask", { question: "Which chart?" });
  assert.equal(r.isError, true);
  assert.match(text(r), /route .*changed/);
  assert.match(text(r), /NOT posted/);
  assert.match(text(r), /Call `ask` again/);
  assert.deepEqual(channel.posts, []);
  assert.equal(await store.size(), 0, "no correlation recorded");

  // On the new route a fresh ask works and is stamped with the new route.
  const ok = await call(service, S1.id, "ask", { question: "Which chart?" });
  assert.equal(ok.isError, undefined);
  assert.equal(channel.posts.length, 1);
  assert.equal(channel.posts[0].channelId, NEW_C);
  const rec = await store.getQuestion(qid(ok));
  assert.equal(rec.channel_id, NEW_C);
});

test("immediate ask: route removed (unconfigured) during the label lookup posts nothing", async () => {
  const { host, channel, service } = makeService();
  host.onList = async () => {
    channel.channelId = "";
  };
  const r = await call(service, S1.id, "ask", { question: "Which chart?" });
  assert.equal(r.isError, true);
  assert.deepEqual(channel.posts, []);
});

test("dashboard-first ask: route change during the baseline read records nothing", async () => {
  const { channel, pending, dashboard, service } = makeService({ wait: 120 });
  dashboard.onBaseline = async () => {
    channel.channelId = NEW_C;
  };
  const r = await call(service, S1.id, "ask", { question: "Hold me?" });
  assert.equal(r.isError, true);
  assert.match(text(r), /NOT posted or recorded/);
  assert.deepEqual(await pending.transact((items) => Object.keys(items)), []);
  assert.deepEqual(channel.posts, []);
});

test("dashboard-first ask: an earlier hold survives a route change during the next ask's baseline", async () => {
  const { channel, pending, dashboard, service } = makeService({ wait: 120 });
  const first = await call(service, S1.id, "ask", { question: "First?" });
  const id = qid(first);
  dashboard.onBaseline = async () => {
    channel.channelId = NEW_C;
  };
  const r = await call(service, S1.id, "ask", { question: "Second?" });
  assert.equal(r.isError, true);
  const items = await pending.transact((it) => structuredClone(it));
  assert.deepEqual(Object.keys(items), [id], "the earlier hold is untouched (onRouteChanged settles it)");
  assert.equal(items[id].channel_id, OLD_C);
  assert.deepEqual(channel.posts, []);
});

function adaptiveStub(channel, policyFn) {
  return {
    enabled: () => true,
    kick: () => {},
    policy: async () => policyFn(channel),
  };
}

test("adaptive ask: route change during the policy read posts and records nothing", async () => {
  for (const policy of ["immediate", "wait", "strong"]) {
    const { channel, pending, store, service } = makeService({ wait: 120 });
    service.adaptive = adaptiveStub(channel, (ch) => {
      ch.channelId = NEW_C;
      return policy;
    });
    const r = await call(service, S1.id, "ask", { question: "Adaptive?" });
    assert.equal(r.isError, true, `${policy}: refused`);
    assert.match(text(r), /route .*changed/);
    assert.deepEqual(channel.posts, [], `${policy}: nothing posted`);
    assert.deepEqual(await pending.transact((it) => Object.keys(it)), [], `${policy}: nothing held`);
    assert.equal(await store.size(), 0);
  }
});

test("adaptive immediate ask: route change during the label lookup posts nothing", async () => {
  const { host, channel, service } = makeService({ wait: 120 });
  service.adaptive = adaptiveStub(channel, () => "immediate");
  host.onList = async () => {
    channel.channelId = NEW_C;
  };
  const r = await call(service, S1.id, "ask", { question: "Adaptive now?" });
  assert.equal(r.isError, true);
  assert.deepEqual(channel.posts, []);
});

test("adaptive ask while disconnected: still the disconnect error, nothing posted", async () => {
  const { channel, service } = makeService({ wait: 120 });
  service.adaptive = adaptiveStub(channel, () => "immediate");
  channel.connected = false;
  const r = await call(service, S1.id, "ask", { question: "Down?" });
  assert.equal(r.isError, true);
  assert.match(text(r), /Slack is disconnected/);
  assert.deepEqual(channel.posts, []);
});

test("adaptive: Slack drops during the policy read: disconnect error, nothing posted or held", async () => {
  const { channel, pending, service } = makeService({ wait: 120 });
  service.adaptive = adaptiveStub(channel, (ch) => {
    ch.connected = false;
    return "immediate";
  });
  const r = await call(service, S1.id, "ask", { question: "Down later?" });
  assert.equal(r.isError, true);
  assert.match(text(r), /Slack is disconnected/);
  assert.deepEqual(channel.posts, []);
  assert.deepEqual(await pending.transact((it) => Object.keys(it)), []);
});

// ---- outbound: held question reaching its deadline ----

test("held question: route change during the final session check posts nothing and tells the session", async () => {
  const { host, channel, pending, service } = makeService({ wait: 120 });
  service.adaptive = adaptiveStub(channel, () => "wait");
  const r = await call(service, S1.id, "ask", { question: "Held?" });
  const id = qid(r);
  await pending.transact((items) => void (items[id].created_at -= 200_000));
  host.onList = async () => {
    channel.channelId = NEW_C;
  };
  await service.evaluateHeld("immediate");
  await settle();
  assert.deepEqual(channel.posts, []);
  assert.deepEqual(await pending.transact((it) => Object.keys(it)), []);
  assert.equal(host.messages.length, 1);
  assert.equal(host.messages[0].session_id, S1.id);
  assert.match(host.messages[0].message, new RegExp(`${id}.*route changed`));
});

test("held question on an unchanged route still posts once to its own route", async () => {
  const { channel, pending, store, service } = makeService({ wait: 120 });
  service.adaptive = adaptiveStub(channel, () => "wait");
  const id = qid(await call(service, S1.id, "ask", { question: "Held?" }));
  await service.evaluateHeld("immediate");
  await settle();
  assert.equal(channel.posts.length, 1);
  assert.equal(channel.posts[0].channelId, OLD_C);
  assert.equal(channel.posts[0].questionId, id);
  assert.equal((await store.getQuestion(id)).channel_id, OLD_C);
  assert.deepEqual(await pending.transact((it) => Object.keys(it)), []);
});

// ---- outbound: follow-ups into an existing thread ----

async function dmSetup() {
  const ctx = makeService({ channelId: DM });
  await ctx.store.bindDM({ questionId: "q_a", sessionId: S1.id, teamId: TEAM, channelId: DM, userId: USER, threadRef: "500.1" });
  await ctx.store.bindDM({ questionId: "q_b", sessionId: S1.id, teamId: TEAM, channelId: DM, userId: USER, threadRef: "600.1" });
  return ctx;
}

test("reply and follow-up ask go to the exact thread; two DM threads for one session both work", async () => {
  const { channel, service } = await dmSetup();
  assert.equal((await call(service, S1.id, "reply", { question_id: "q_a", message: "to A" })).isError, undefined);
  assert.equal((await call(service, S1.id, "reply", { question_id: "q_b", message: "to B" })).isError, undefined);
  assert.equal((await call(service, S1.id, "ask", { question_id: "q_a", question: "A again?" })).isError, undefined);
  assert.deepEqual(
    channel.posts.map((p) => [p.channelId, p.threadRef, p.text]),
    [
      [DM, "500.1", "to A"],
      [DM, "600.1", "to B"],
      [DM, "500.1", "A again?"],
    ],
  );
  // Another session cannot use them.
  const other = await call(service, S2.id, "reply", { question_id: "q_a", message: "steal" });
  assert.equal(other.isError, true);
  assert.equal(channel.posts.length, 3);
});

test("DM reply: route change during the session check posts nothing on the new route", async () => {
  for (const newRoute of [DM2, NEW_C]) {
    const { host, channel, service } = await dmSetup();
    host.onList = async () => {
      channel.channelId = newRoute;
    };
    const r = await call(service, S1.id, "reply", { question_id: "q_a", message: "late" });
    assert.equal(r.isError, true, `${newRoute}: refused`);
    assert.match(text(r), /no longer allowed|no longer configured/);
    assert.deepEqual(channel.posts, [], `${newRoute}: nothing posted`);
  }
});

test("follow-up ask on a stale DM route is an actionable error and posts nothing", async () => {
  const { channel, service } = await dmSetup();
  channel.channelId = DM2;
  const r = await call(service, S1.id, "ask", { question_id: "q_a", question: "still there?" });
  assert.equal(r.isError, true);
  assert.match(text(r), /no longer configured/);
  assert.match(text(r), /Call `ask` without question_id/);
  assert.deepEqual(channel.posts, []);
});

test("channel reply: stale route after a route change is refused with an actionable error", async () => {
  const { channel, service } = makeService();
  const id = qid(await call(service, S1.id, "ask", { question: "Q?" }));
  channel.channelId = NEW_C;
  const r = await call(service, S1.id, "reply", { question_id: id, message: "follow-up" });
  assert.equal(r.isError, true);
  assert.match(text(r), /no longer configured/);
  assert.match(text(r), /Nothing was posted/);
  assert.equal(onNew(channel.posts).length, 0);
  assert.equal(channel.posts.length, 1, "only the original question");
});

test("DM reply while disconnected: disconnect error, nothing posted", async () => {
  const { channel, service } = await dmSetup();
  channel.connected = false;
  const r = await call(service, S1.id, "reply", { question_id: "q_a", message: "down" });
  assert.equal(r.isError, true);
  assert.match(text(r), /Slack is disconnected/);
  assert.deepEqual(channel.posts, []);
});

// ---- inbound DM thread replies ----

let evSeq = 0;
function inboundDM(channel, { threadRef, text, channelId = DM, userId = USER }) {
  evSeq += 1;
  channel.cb({
    teamId: TEAM,
    channelId,
    userId,
    text,
    ts: `${900 + evSeq}.0001`,
    threadRef,
    eventId: `Ev_route_${evSeq}`,
  });
}

test("inbound DM: old and new threads of one session both deliver, each with its own ID", async () => {
  const { host, channel } = await dmSetup();
  inboundDM(channel, { threadRef: "500.1", text: "in A" });
  inboundDM(channel, { threadRef: "600.1", text: "in B" });
  inboundDM(channel, { threadRef: "500.1", text: "A again" });
  await settle();
  assert.equal(host.messages.length, 3);
  for (const m of host.messages) assert.equal(m.session_id, S1.id);
  assert.match(host.messages[0].message, /question_id=q_a[\s\S]*in A/);
  assert.match(host.messages[1].message, /question_id=q_b[\s\S]*in B/);
  assert.match(host.messages[2].message, /question_id=q_a[\s\S]*A again/);
  assert.ok(!host.messages[1].message.includes("q_a"));
  // Receipts go to the thread each message came from.
  const receipts = channel.posts.filter((p) => p.kind === "dm");
  assert.deepEqual(receipts.map((p) => p.threadRef), ["500.1", "600.1", "500.1"]);
});

test("inbound DM: a thread unlinked while the session was checked is rejected, nothing delivered", async () => {
  const { host, channel, service } = await dmSetup();
  host.onList = async () => {
    await service.onLifecycle({ kind: "archived", session_id: S1.id }); // drops both links
  };
  inboundDM(channel, { threadRef: "500.1", text: "too late" });
  await settle();
  assert.deepEqual(host.messages, [], "no delivery to any session");
  const fb = channel.posts.filter((p) => p.kind === "dm");
  assert.equal(fb.length, 1);
  assert.equal(fb[0].threadRef, "500.1");
  assert.match(fb[0].text, /no longer linked[\s\S]*Nothing was delivered/);
});

test("inbound DM: stale thread on an old DM route is never delivered after a route change", async () => {
  const { host, channel } = await dmSetup();
  host.onList = async () => {
    channel.channelId = DM2;
  };
  inboundDM(channel, { threadRef: "500.1", text: "moved" });
  await settle();
  assert.deepEqual(host.messages, []);
  assert.deepEqual(channel.posts, [], "no feedback leaks into the new DM");
  // And an event addressed to the old DM after the change is ignored outright.
  inboundDM(channel, { threadRef: "600.1", text: "old dm" });
  await settle();
  assert.deepEqual(host.messages, []);
  assert.deepEqual(channel.posts, []);
});

test("inbound DM: an archived session is rejected even with its links present", async () => {
  const { host, channel } = await dmSetup();
  host.sessions = [{ ...S1, archived: true }, S2];
  inboundDM(channel, { threadRef: "600.1", text: "hello?" });
  await settle();
  assert.deepEqual(host.messages, []);
  const fb = channel.posts.filter((p) => p.kind === "dm");
  assert.equal(fb.length, 1);
  assert.match(fb[0].text, /no longer available/);
});

test("ordinary channel replies are unchanged: delivered to the asking session, stale route ignored", async () => {
  const { host, channel, service } = makeService();
  const id = qid(await call(service, S1.id, "ask", { question: "Pick?" }));
  const thread = channel.posts[0].ts;
  channel.cb({ threadRef: thread, userId: USER, text: "the bar chart", eventId: "Ev_c1", teamId: TEAM, channelId: OLD_C });
  await settle();
  assert.equal(host.messages.length, 1);
  assert.equal(host.messages[0].session_id, S1.id);
  assert.match(host.messages[0].message, new RegExp(`${id}[\\s\\S]*the bar chart`));
  // The same thread ts arriving on another channel never correlates.
  channel.cb({ threadRef: thread, userId: USER, text: "x", eventId: "Ev_c2", teamId: TEAM, channelId: NEW_C });
  await settle();
  assert.equal(host.messages.length, 1);
});
