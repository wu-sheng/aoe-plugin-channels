// Guards on answering native cards: expiry, a route or config change during
// the reservation write, competing answers, and the outcome text.
// Everything is stubbed: no Slack, no AoE daemon, no event database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeReplies, fingerprint } from "../src/native-replies.mjs";

const KEY = "0123456789abcdef01234567";
const TS = "1700000000.000100";
const SID = "sess1234abcd";
const NONCE = "a".repeat(32);
const DAY = 24 * 3600_000;
const REQUEST = { nonce: NONCE, title: "rm -rf /secret-path", options: [{ option_id: "o1", kind: "allow_once", name: "Allow SECRET" }] };

function setup({ age = 0, st = "open", stored = true } = {}) {
  let t = 10 * DAY;
  const calls = { resolve: 0, updates: [], dms: [], slack: 0 };
  let saved = stored
    ? {
        cards: {
          [KEY]: { s: SID, n: NONCE, k: "approval", c: 1, t: "T1", ch: "D1", u: "U1", ts: TS, h: fingerprint(REQUEST), st, at: t - age },
        },
      }
    : { cards: {} };
  const hooks = { onSet: null, load: null };
  const host = {
    storageGet: async () => structuredClone(saved),
    storageSet: async (_k, v) => {
      saved = structuredClone(v);
      await hooks.onSet?.();
    },
    sessionsList: async () => [{ id: SID }],
  };
  const channel = {
    allowedUsers: new Set(["U1"]),
    isConfigured: () => true,
    teamId: "T1",
    channelId: "D1",
    authVerified: true,
    connected: true,
    postNative: async () => ({ threadRef: TS }),
    updateNative: async (u) => calls.updates.push(u.text),
    postDM: async (d) => calls.dms.push(d.text),
  };
  const adaptive = { on: true, enabled: () => adaptive.on, noteSlack: () => calls.slack++ };
  const service = {
    config: { nativeReplies: true, nativeRepliesPort: 8080, dashboardUrl: "https://desk.example.org" },
    isLive: () => true,
    adaptive,
  };
  const modules = {
    api: {
      loadRequest: async () => (hooks.load ? hooks.load() : structuredClone(REQUEST)),
      resolveRequest: async () => {
        calls.resolve++;
        return hooks.outcome ?? "ok";
      },
    },
    card: {
      buildCard: () => ({ text: "card", blocks: [{}] }),
      parseAnswer: (_r, _q, _k, input) => (input.value === "deny" ? { decision: "Cancelled" } : { decision: "Allow", option_id: "o1" }),
    },
  };
  const nr = new NativeReplies({ host, channel, service, dashboard: { path: "/x/acp_events.db" }, now: () => t, modules });
  const click = (over = {}) =>
    nr.handleAction({ teamId: "T1", channelId: "D1", userId: "U1", threadRef: TS, key: KEY, value: "allow", ...over });
  return {
    nr, calls, hooks, adaptive, service, channel, click,
    get saved() {
      return saved;
    },
    advance: (ms) => (t += ms),
  };
}

test("an expired card that was never pruned by a save does not answer", async () => {
  const s = setup({ age: DAY + 1 });
  await s.click();
  assert.equal(s.calls.resolve, 0);
  assert.match(s.calls.dms.join("\n"), /expired/);
});

test("a card stamped in the future is not trusted", async () => {
  const s = setup({ age: -DAY });
  await s.click();
  assert.equal(s.calls.resolve, 0);
});

test("a card that expires during the reservation write is not answered", async () => {
  const s = setup({ age: DAY - 1000 });
  s.hooks.onSet = () => s.advance(2000);
  await s.click();
  assert.equal(s.calls.resolve, 0);
});

for (const [name, change] of [
  ["adaptive delivery is disabled", (s) => (s.adaptive.on = false)],
  ["native replies are disabled", (s) => (s.service.config.nativeReplies = false)],
  ["the daemon port changes", (s) => (s.service.config.nativeRepliesPort = 9090)],
  ["Slack disconnects", (s) => (s.channel.connected = false)],
  ["the channel changes", (s) => (s.channel.channelId = "D2")],
]) {
  test(`nothing is sent when ${name} during the reservation write`, async () => {
    const s = setup();
    let once = true;
    s.hooks.onSet = () => {
      if (once) change(s);
      once = false;
    };
    await s.click();
    assert.equal(s.calls.resolve, 0);
    assert.notEqual(s.saved.cards[KEY]?.st, "done");
  });
}

test("with adaptive delivery off the card is ignored and not counted as activity", async () => {
  const s = setup();
  s.adaptive.on = false;
  await s.click();
  assert.equal(s.calls.resolve, 0);
  assert.equal(s.calls.slack, 0);
});

test("only a click bound to the card counts as Slack activity", async () => {
  const s = setup();
  await s.click({ threadRef: "1700000000.000999" });
  await s.click({ key: "f".repeat(24) });
  assert.equal(s.calls.slack, 0);
  await s.click();
  assert.equal(s.calls.slack, 1);
});

test("two concurrent clicks answer once", async () => {
  const s = setup();
  await Promise.all([s.click(), s.click(), s.click()]);
  assert.equal(s.calls.resolve, 1);
  assert.equal(s.saved.cards[KEY].st, "done");
  assert.equal(s.calls.updates.length, 1);
  assert.match(s.calls.updates[0], /Answered/);
});

test("a delayed stale check does not overwrite another click's success", async () => {
  const s = setup();
  let release;
  const gate = new Promise((r) => (release = r));
  let n = 0;
  s.hooks.load = async () => {
    if (n++ === 0) {
      await gate; // the first click's lookup finishes late and finds the request gone
      return null;
    }
    return structuredClone(REQUEST);
  };
  const slow = s.click();
  await new Promise((r) => setImmediate(r));
  await s.click(); // answers successfully meanwhile
  release();
  await slow;
  assert.equal(s.calls.resolve, 1);
  assert.equal(s.saved.cards[KEY].st, "done");
  assert.equal(s.calls.updates.length, 1);
  assert.match(s.calls.updates[0], /Approved once/);
  assert.doesNotMatch(s.calls.updates.join("\n"), /no longer pending/);
});

test("a delayed stale check does not overwrite a busy answer", async () => {
  const s = setup();
  let finish;
  let release;
  const gate = new Promise((r) => (release = r));
  let n = 0;
  s.hooks.load = async () => {
    if (n++ === 0) {
      await gate;
      return null;
    }
    return structuredClone(REQUEST);
  };
  // Hold the second click inside resolveRequest (card busy).
  let inResolve;
  const resolving = new Promise((r) => (inResolve = r));
  const held = new Promise((r) => (finish = r));
  const api = (await s.nr.mods).api;
  api.resolveRequest = async () => {
    s.calls.resolve++;
    inResolve();
    await held;
    return "ok";
  };
  const slow = s.click();
  await new Promise((r) => setImmediate(r));
  const fast = s.click();
  await resolving;
  release();
  await slow; // finds the request gone while the other click is busy
  assert.equal(s.saved.cards[KEY].st, "busy");
  assert.equal(s.calls.updates.length, 0);
  finish();
  await fast;
  assert.equal(s.calls.updates.length, 1);
  assert.match(s.calls.updates[0], /Approved once/);
});

test("the outcome keeps the session's short ID and names the decision, not the request", async () => {
  const s = setup();
  await s.click();
  const [text] = s.calls.updates;
  assert.match(text, /Answered from Slack: Approved once/);
  assert.match(text, /session sess1234/);
  assert.doesNotMatch(text, /SECRET|secret-path|o1|desk\.example/);

  const d = setup();
  await d.click({ value: "deny" });
  assert.match(d.calls.updates[0], /Cancelled/);
});

test("an unconfirmed answer keeps the dashboard link", async () => {
  const s = setup();
  s.hooks.outcome = "unknown";
  await s.click();
  assert.equal(s.calls.resolve, 1);
  assert.match(s.calls.updates[0], /did not confirm/);
  assert.match(s.calls.updates[0], /https:\/\/desk\.example\.org\/desktop#\/session\/sess1234abcd/);
  assert.equal(s.saved.cards[KEY].st, "done");
});

test("a session ID with unsafe characters is not echoed", async () => {
  const s = setup();
  const bad = "x*<@U9>";
  s.saved.cards[KEY].s = bad; // read by the worker's first storageGet
  s.nr.host.sessionsList = async () => [{ id: bad }];
  await s.click();
  assert.equal(s.calls.updates.length, 1);
  assert.doesNotMatch(s.calls.updates[0], /<@|\*/);
});
