// CorrelationStore: durability, count/byte bounding, expiry, dedup, lifecycle
// cleanup. Unit-level, driving the store with a fake host-storage backend.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CorrelationStore, newQuestionId } from "../src/store.mjs";

function fakeHost() {
  const map = new Map();
  return {
    map,
    async storageGet(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async storageSet(key, value) {
      // Round-trip through JSON like the real host would, to catch non-serializable state.
      map.set(key, JSON.parse(JSON.stringify(value)));
    },
  };
}

test("question ids are unique and prefixed", () => {
  const seen = new Set();
  for (let i = 0; i < 1000; i++) {
    const id = newQuestionId();
    assert.match(id, /^q_[0-9a-f]{12}$/);
    assert.ok(!seen.has(id));
    seen.add(id);
  }
});

test("adds and looks up by id and by thread ref", async () => {
  const host = fakeHost();
  const store = new CorrelationStore(host);
  await store.addQuestion({
    questionId: "q1",
    sessionId: "s1",
    teamId: "T", channelId: "C",
    threadRef: "100.1",
    ttlMs: 60_000,
    maxQuestions: 10,
  });
  const byId = await store.getQuestion("q1");
  assert.equal(byId.session_id, "s1");
  const byThread = await store.findByThreadRef("100.1", { teamId: "T", channelId: "C" });
  assert.equal(byThread.questionId, "q1");
  assert.equal(await store.findByThreadRef("nope", { teamId: "T", channelId: "C" }), null);
});

test("findByThreadRef requires the bound team and channel to match", async () => {
  const host = fakeHost();
  const store = new CorrelationStore(host);
  await store.addQuestion({
    questionId: "q1",
    sessionId: "s1",
    teamId: "T1",
    channelId: "C1",
    threadRef: "100.1",
    ttlMs: 60_000,
    maxQuestions: 10,
  });
  // Right thread, wrong channel or team: no match (prevents leaking old threads).
  assert.equal(await store.findByThreadRef("100.1", { teamId: "T1", channelId: "C2" }), null);
  assert.equal(await store.findByThreadRef("100.1", { teamId: "T2", channelId: "C1" }), null);
  // Exact route: match.
  const hit = await store.findByThreadRef("100.1", { teamId: "T1", channelId: "C1" });
  assert.equal(hit.questionId, "q1");
});

test("a storage read error is not mistaken for empty state", async () => {
  let fail = true;
  const host = {
    async storageGet() {
      if (fail) throw new Error("storage unavailable");
      return null;
    },
    async storageSet() {},
  };
  const store = new CorrelationStore(host);
  await assert.rejects(() => store.markSeen("E1"), /storage unavailable/);
  // Recover: once storage works, state loads fresh rather than staying wiped.
  fail = false;
  assert.equal(await store.markSeen("E1"), true);
});

test("expired questions are not returned and are swept", async () => {
  let clock = 0;
  const host = fakeHost();
  const store = new CorrelationStore(host, () => clock);
  await store.addQuestion({ questionId: "q1", sessionId: "s1", teamId: "T", channelId: "C", threadRef: "t1", ttlMs: 1000, maxQuestions: 10 });
  clock = 1500;
  assert.equal(await store.getQuestion("q1"), null);
  assert.equal(await store.findByThreadRef("t1", { teamId: "T", channelId: "C" }), null);
});

test("enforces the max-active-questions bound, evicting oldest", async () => {
  let clock = 0;
  const host = fakeHost();
  const store = new CorrelationStore(host, () => clock);
  for (let i = 0; i < 10; i++) {
    clock = i;
    await store.addQuestion({
      questionId: `q${i}`,
      sessionId: `s${i}`,
      teamId: "T", channelId: "C",
      threadRef: `t${i}`,
      ttlMs: 1_000_000,
      maxQuestions: 5,
    });
  }
  assert.equal(await store.size(), 5);
  // The five oldest are gone; the five newest remain.
  assert.equal(await store.getQuestion("q0"), null);
  assert.equal(await store.getQuestion("q4"), null);
  assert.ok(await store.getQuestion("q5"));
  assert.ok(await store.getQuestion("q9"));
});

test("stored value stays under the 64 KiB host cap even under pressure", async () => {
  let clock = 0;
  const host = fakeHost();
  const store = new CorrelationStore(host, () => ++clock);
  for (let i = 0; i < 2000; i++) {
    await store.addQuestion({
      questionId: newQuestionId(),
      sessionId: "session-" + i,
      teamId: "T0", channelId: "C01234567",
      threadRef: `17000000${i}.000100`,
      ttlMs: 1_000_000,
      maxQuestions: 2000,
    });
  }
  const bytes = JSON.stringify(host.map.get("state.v1")).length;
  assert.ok(bytes < 64 * 1024, `state is ${bytes} bytes, must stay under 64 KiB`);
});

test("markSeen returns true once then false for duplicates", async () => {
  const host = fakeHost();
  const store = new CorrelationStore(host);
  assert.equal(await store.markSeen("E1"), true);
  assert.equal(await store.markSeen("E1"), false);
  assert.equal(await store.markSeen("E2"), true);
});

test("dedup memory is bounded and survives reload", async () => {
  const host = fakeHost();
  const store = new CorrelationStore(host);
  for (let i = 0; i < 1000; i++) await store.markSeen("E" + i);
  const seen = host.map.get("state.v1").seen;
  assert.ok(seen.length <= 400, `seen ring is ${seen.length}, must be bounded`);

  // A fresh store over the same storage still remembers recent ids.
  const store2 = new CorrelationStore(host);
  assert.equal(await store2.markSeen("E999"), false); // recent: remembered.
  assert.equal(await store2.markSeen("E0"), true); // old: evicted, treated as new.
});

test("dropSession removes only that session's correlations", async () => {
  const host = fakeHost();
  const store = new CorrelationStore(host);
  await store.addQuestion({ questionId: "qA", sessionId: "s1", teamId: "T", channelId: "C", threadRef: "a", ttlMs: 1e6, maxQuestions: 10 });
  await store.addQuestion({ questionId: "qB", sessionId: "s1", teamId: "T", channelId: "C", threadRef: "b", ttlMs: 1e6, maxQuestions: 10 });
  await store.addQuestion({ questionId: "qC", sessionId: "s2", teamId: "T", channelId: "C", threadRef: "c", ttlMs: 1e6, maxQuestions: 10 });
  assert.equal(await store.dropSession("s1"), true);
  assert.equal(await store.getQuestion("qA"), null);
  assert.equal(await store.getQuestion("qB"), null);
  assert.ok(await store.getQuestion("qC"));
});
