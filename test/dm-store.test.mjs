// CorrelationStore DM threads: durable, bounded, unique bindings for explicit
// user-chosen Slack DM conversations, independent of ordinary question TTL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CorrelationStore, DMConflictError, DM_MAX_ENTRIES, DM_MAX_BYTES } from "../src/store.mjs";

function fakeHost() {
  const map = new Map();
  return {
    map,
    failGet: null,
    failSet: null,
    sets: 0,
    async storageGet(key) {
      if (this.failGet?.(key)) throw new Error("storage get failed");
      return map.has(key) ? JSON.parse(JSON.stringify(map.get(key))) : null;
    },
    async storageSet(key, value) {
      if (this.failSet?.(key)) throw new Error("storage set failed");
      this.sets += 1;
      map.set(key, JSON.parse(JSON.stringify(value)));
    },
  };
}

const R = { teamId: "T1", channelId: "D1" };
const bind = (store, over = {}) =>
  store.bindDM({ questionId: "q_dm1", sessionId: "s1", userId: "U1", threadRef: "1700.0001", ...R, ...over });
const ask = (store, over = {}) =>
  store.addQuestion({
    questionId: "q_o1", sessionId: "s9", teamId: "T1", channelId: "C1",
    threadRef: "1600.0001", ttlMs: 1000, maxQuestions: 5, ...over,
  });

test("bindDM returns the record via getQuestion and findByThreadRef", async () => {
  const host = fakeHost();
  const store = new CorrelationStore(host, () => 42);
  const rec = await bind(store);
  const want = {
    questionId: "q_dm1", session_id: "s1", team_id: "T1", channel_id: "D1",
    thread_ref: "1700.0001", dm_user_id: "U1", created_at: 42, opened_at: 42,
  };
  assert.deepEqual(rec, want);
  assert.deepEqual(await store.getQuestion("q_dm1"), want);
  assert.deepEqual(await store.findByThreadRef("1700.0001", R), want);
  // Route must match.
  assert.equal(await store.findByThreadRef("1700.0001", { teamId: "T1", channelId: "D2" }), null);
  assert.equal(await store.findByThreadRef("1700.0001", { teamId: "T2", channelId: "D1" }), null);
  // Stored under its own key, routing fields only.
  assert.deepEqual(Object.keys(host.map.get("dm.v1").threads.q_dm1).sort(),
    ["channel_id", "created_at", "dm_user_id", "opened_at", "session_id", "team_id", "thread_ref"]);
});

test("DM threads survive restart and ordinary question TTL", async () => {
  let clock = 0;
  const host = fakeHost();
  const store = new CorrelationStore(host, () => clock);
  await bind(store);
  await ask(store);
  clock = 10 * 24 * 3600 * 1000; // far past any question TTL
  const store2 = new CorrelationStore(host, () => clock);
  assert.equal((await store2.getQuestion("q_dm1")).session_id, "s1");
  assert.equal((await store2.findByThreadRef("1700.0001", R)).questionId, "q_dm1");
  assert.equal(await store2.getQuestion("q_o1"), null); // ordinary one expired as before
});

test("ordinary question pressure never evicts DM threads", async () => {
  let clock = 0;
  const host = fakeHost();
  const store = new CorrelationStore(host, () => ++clock);
  await bind(store);
  for (let i = 0; i < 2000; i++) {
    await ask(store, {
      questionId: `q_o${i}`, sessionId: `session-${i}`, threadRef: `17000000${i}.000100`,
      ttlMs: 1e9, maxQuestions: 2000,
    });
  }
  assert.ok((await store.getQuestion("q_dm1")));
  assert.ok(!("q_dm1" in host.map.get("state.v1").questions));
  assert.ok(Buffer.byteLength(JSON.stringify(host.map.get("state.v1"))) <= 60000);
});

test("ordinary questions behave as before alongside DM threads", async () => {
  let clock = 0;
  const host = fakeHost();
  const store = new CorrelationStore(host, () => clock);
  await bind(store);
  await ask(store);
  assert.equal((await store.findByThreadRef("1600.0001", { teamId: "T1", channelId: "C1" })).questionId, "q_o1");
  assert.equal(await store.size(), 1);
  clock = 2000;
  assert.equal(await store.getQuestion("q_o1"), null);
  assert.equal(await store.size(), 0);
  assert.equal(await store.dmSize(), 1);
});

test("binding is unique and never rebinds", async () => {
  const host = fakeHost();
  const store = new CorrelationStore(host, () => 1);
  await bind(store);
  // Same thread, another session or ID.
  await assert.rejects(() => bind(store, { sessionId: "s2" }), DMConflictError);
  await assert.rejects(() => bind(store, { questionId: "q_dm2" }), DMConflictError);
  await assert.rejects(() => bind(store, { questionId: "q_dm2", sessionId: "s2" }), DMConflictError);
  // Same ID, another thread / user / route.
  await assert.rejects(() => bind(store, { threadRef: "1700.0002" }), DMConflictError);
  await assert.rejects(() => bind(store, { userId: "U2" }), DMConflictError);
  await assert.rejects(() => bind(store, { channelId: "D2" }), DMConflictError);
  // Same thread ts in another channel is a different thread.
  await bind(store, { questionId: "q_dm3", sessionId: "s3", channelId: "D3" });
  assert.equal((await store.findByThreadRef("1700.0001", R)).session_id, "s1");
  assert.equal((await store.findByThreadRef("1700.0001", { teamId: "T1", channelId: "D3" })).session_id, "s3");
  assert.equal(await store.dmSize(), 2);
});

test("identical rebind is idempotent and refreshes opened_at", async () => {
  let clock = 5;
  const store = new CorrelationStore(fakeHost(), () => clock);
  await bind(store);
  clock = 9;
  const rec = await bind(store);
  assert.equal(rec.created_at, 5);
  assert.equal(rec.opened_at, 9);
  assert.equal(await store.dmSize(), 1);
});

test("bindDM refuses to take over a live ordinary question's ID or thread", async () => {
  const store = new CorrelationStore(fakeHost(), () => 0);
  await ask(store, { ttlMs: 1e6 });
  await assert.rejects(() => bind(store, { questionId: "q_o1" }), DMConflictError);
  await assert.rejects(
    () => bind(store, { questionId: "q_x", teamId: "T1", channelId: "C1", threadRef: "1600.0001", sessionId: "s9" }),
    DMConflictError,
  );
  assert.equal(await store.dmSize(), 0);
  assert.equal((await store.getQuestion("q_o1")).session_id, "s9");
});

test("bindDM validates its input", async () => {
  const store = new CorrelationStore(fakeHost());
  await assert.rejects(() => bind(store, { threadRef: "" }), TypeError);
  await assert.rejects(() => bind(store, { userId: undefined }), TypeError);
  await assert.rejects(() => bind(store, { sessionId: "x".repeat(300) }), TypeError);
  await assert.rejects(() => store.bindDM(), TypeError);
  assert.equal(await store.dmSize(), 0);
});

test("count bound keeps the most recently opened threads", async () => {
  let clock = 0;
  const host = fakeHost();
  const store = new CorrelationStore(host, () => ++clock);
  for (let i = 0; i < DM_MAX_ENTRIES + 20; i++) {
    await bind(store, { questionId: `q_d${i}`, sessionId: `s${i}`, threadRef: `1700.${i}` });
    if (i === 100) await bind(store, { questionId: "q_d0", sessionId: "s0", threadRef: "1700.0" }); // reopen
  }
  assert.equal(await store.dmSize(), DM_MAX_ENTRIES);
  assert.ok(await store.getQuestion("q_d0")); // reopened recently enough
  assert.equal(await store.getQuestion("q_d1"), null);
  assert.equal(await store.findByThreadRef("1700.20", R), null);
  assert.ok(await store.getQuestion(`q_d${DM_MAX_ENTRIES + 19}`));
  assert.equal(Object.keys(host.map.get("dm.v1").threads).length, DM_MAX_ENTRIES);
});

test("byte bound holds with maximum-size identifiers", async () => {
  let clock = 0;
  const host = fakeHost();
  const store = new CorrelationStore(host, () => ++clock);
  const big = (p, i) => (p + i + "_").padEnd(256, "x");
  let last;
  for (let i = 0; i < DM_MAX_ENTRIES; i++) {
    last = await bind(store, {
      questionId: big("q", i), sessionId: big("s", i), teamId: big("T", 0),
      channelId: big("D", 0), userId: big("U", i), threadRef: big("t", i),
    });
  }
  const bytes = Buffer.byteLength(JSON.stringify(host.map.get("dm.v1")), "utf8");
  assert.ok(bytes <= DM_MAX_BYTES, `dm state is ${bytes} bytes`);
  assert.ok((await store.dmSize()) < DM_MAX_ENTRIES);
  assert.deepEqual(await store.getQuestion(last.questionId), last); // newest kept
});

test("dropSession clears DM threads too, and only that session's", async () => {
  const host = fakeHost();
  const store = new CorrelationStore(host, () => 0);
  await bind(store);
  await bind(store, { questionId: "q_dm2", threadRef: "1700.0002" });
  await bind(store, { questionId: "q_dm3", sessionId: "s2", threadRef: "1700.0003" });
  await ask(store, { sessionId: "s1", ttlMs: 1e6 });
  assert.equal(await store.dropSession("s1"), true);
  assert.equal(await store.getQuestion("q_dm1"), null);
  assert.equal(await store.findByThreadRef("1700.0002", R), null);
  assert.equal(await store.getQuestion("q_o1"), null);
  assert.ok(await store.getQuestion("q_dm3"));
  const store2 = new CorrelationStore(host, () => 0);
  assert.equal(await store2.getQuestion("q_dm1"), null);
  assert.ok(await store2.getQuestion("q_dm3"));
  assert.equal(await store.dropSession("nobody"), false);
});

test("a DM-only session is dropped", async () => {
  const store = new CorrelationStore(fakeHost());
  await bind(store);
  assert.equal(await store.dropSession("s1"), true);
  assert.equal(await store.dmSize(), 0);
});

test("a failed DM write changes nothing and later binds still work", async () => {
  const host = fakeHost();
  const store = new CorrelationStore(host, () => 0);
  host.failSet = (k) => k === "dm.v1";
  await assert.rejects(() => bind(store), /storage set failed/);
  assert.equal(await store.getQuestion("q_dm1"), null);
  assert.equal(await store.findByThreadRef("1700.0001", R), null);
  host.failSet = null;
  await bind(store);
  host.failSet = (k) => k === "dm.v1";
  await assert.rejects(() => store.dropSession("s1"), /storage set failed/);
  assert.ok(await store.getQuestion("q_dm1")); // memory matches storage
  host.failSet = null;
  assert.equal(await store.dropSession("s1"), true);
  assert.equal(await new CorrelationStore(host).getQuestion("q_dm1"), null);
});

test("a DM read error is not mistaken for empty state", async () => {
  const host = fakeHost();
  await bind(new CorrelationStore(host, () => 0));
  host.failGet = (k) => k === "dm.v1";
  const store = new CorrelationStore(host, () => 0);
  // Cannot bind over (or route around) a binding it failed to read.
  await assert.rejects(() => bind(store, { sessionId: "s2" }), /storage get failed/);
  await assert.rejects(() => store.findByThreadRef("1700.0001", R), /storage get failed/);
  assert.equal(host.map.get("dm.v1").threads.q_dm1.session_id, "s1");
  host.failGet = null;
  assert.equal((await store.findByThreadRef("1700.0001", R)).session_id, "s1");
  await assert.rejects(() => bind(store, { sessionId: "s2" }), DMConflictError);
});

test("malformed or duplicate stored records are ignored on load", async () => {
  const host = fakeHost();
  host.map.set("dm.v1", {
    threads: {
      q_bad: { session_id: "s1" },
      q_new: { session_id: "s2", team_id: "T1", channel_id: "D1", thread_ref: "1", dm_user_id: "U", created_at: 9, opened_at: 9 },
      q_old: { session_id: "s1", team_id: "T1", channel_id: "D1", thread_ref: "1", dm_user_id: "U", created_at: 1, opened_at: 1 },
    },
  });
  const store = new CorrelationStore(host);
  assert.equal(await store.getQuestion("q_bad"), null);
  assert.equal((await store.findByThreadRef("1", R)).questionId, "q_old"); // earliest binding wins
  assert.equal(await store.getQuestion("q_new"), null);
});

test("concurrent binds of one thread yield exactly one binding", async () => {
  const store = new CorrelationStore(fakeHost());
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) => bind(store, { questionId: `q_c${i}`, sessionId: `s${i}` })),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(results.filter((r) => r.status === "rejected").every((r) => r.reason instanceof DMConflictError));
  assert.equal(await store.dmSize(), 1);
});
