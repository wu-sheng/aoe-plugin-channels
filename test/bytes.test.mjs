// CorrelationStore byte ceiling: every write must keep the UTF-8 serialized
// document <= 60000 bytes, including multi-byte content and large seen ids.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CorrelationStore } from "../src/store.mjs";

const LIMIT = 60000;
const KEY = "state.v1";

function fakeHost() {
  const map = new Map();
  const writes = [];
  return {
    map,
    writes,
    async storageGet(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async storageSet(key, value) {
      const json = JSON.stringify(value);
      writes.push(Buffer.byteLength(json, "utf8"));
      map.set(key, JSON.parse(json));
    },
  };
}

const utf8 = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const assertAllWritesBounded = (host) => {
  for (const n of host.writes) assert.ok(n <= LIMIT, `write of ${n} bytes exceeds ${LIMIT}`);
};

// 3-byte CJK + 4-byte emoji: UTF-8 size is far larger than String#length.
const big = (tag, n) => tag + "漢字😀".repeat(n);

test("large multi-byte question records stay under the exact UTF-8 ceiling", async () => {
  let clock = 0;
  const host = fakeHost();
  const store = new CorrelationStore(host, () => clock);
  for (let i = 0; i < 60; i++) {
    clock += 1;
    await store.addQuestion({
      questionId: `q${i}`,
      sessionId: big(`s${i}-`, 100),
      teamId: "T",
      channelId: "C",
      threadRef: big(`t${i}-`, 200),
      ttlMs: 1e9,
      maxQuestions: 1000,
    });
  }
  assertAllWritesBounded(host);
  const doc = host.map.get(KEY);
  const json = JSON.stringify(doc);
  // The old .length check would have let this through: UTF-8 is much bigger.
  assert.ok(Buffer.byteLength(json, "utf8") > json.length * 2);
  // Oldest evicted, newest kept.
  assert.equal(await store.getQuestion("q0"), null);
  assert.ok(await store.getQuestion("q59"));
  // Not over-evicting: adding back the smallest evicted record would overflow.
  const recSize = utf8("q0") + 1 + utf8(doc.questions.q59) + 1;
  assert.ok(utf8(doc) + recSize > LIMIT - 50, `evicted too much: ${utf8(doc)} bytes`);
});

test("oversized non-ASCII seen ids are bounded, oldest dropped, dedup intact", async () => {
  const host = fakeHost();
  const store = new CorrelationStore(host);
  const id = (i) => big(`ev${i}-`, 120); // ~840 UTF-8 bytes each
  for (let i = 0; i < 400; i++) assert.equal(await store.markSeen(id(i)), true);
  assertAllWritesBounded(host);

  const doc = host.map.get(KEY);
  assert.ok(doc.seen.length < 400 && doc.seen.length > 0);
  assert.equal(doc.seen.at(-1), id(399));
  assert.ok(!doc.seen.includes(id(0)));
  // Newest is still deduped; in-memory set matches what was persisted.
  assert.equal(await store.markSeen(id(399)), false);
  assert.equal(await store.markSeen(id(0)), true);

  // A fresh store loaded from storage agrees.
  const reloaded = new CorrelationStore(host);
  assert.equal(await reloaded.markSeen(id(399)), false);
  assertAllWritesBounded(host);
});

test("questions are evicted before seen ids", async () => {
  let clock = 0;
  const host = fakeHost();
  const store = new CorrelationStore(host, () => clock);
  for (let i = 0; i < 10; i++) {
    clock += 1;
    await store.addQuestion({
      questionId: `q${i}`,
      sessionId: "s",
      teamId: "T",
      channelId: "C",
      threadRef: big(`t${i}-`, 300), // ~3 KB each
      ttlMs: 1e9,
      maxQuestions: 1000,
    });
  }
  // ~30 KB of questions, then push seen ids past the ceiling.
  for (let i = 0; i < 50; i++) await store.markSeen(big(`e${i}-`, 100)); // ~700 B each
  assertAllWritesBounded(host);
  const doc = host.map.get(KEY);
  assert.equal(doc.seen.length, 50, "seen ids kept while questions remain to evict");
  assert.ok(Object.keys(doc.questions).length < 10);
  assert.ok(!("q0" in doc.questions));
});

test("a single record larger than the ceiling is evicted, not persisted", async () => {
  const host = fakeHost();
  const store = new CorrelationStore(host);
  await store.addQuestion({
    questionId: "huge",
    sessionId: "s",
    teamId: "T",
    channelId: "C",
    threadRef: "😀".repeat(20000), // 80 KB UTF-8, 40 K UTF-16 units
    ttlMs: 1e9,
    maxQuestions: 10,
  });
  assertAllWritesBounded(host);
  assert.equal(await store.size(), 0);
  // A single huge seen id is dropped too.
  await store.markSeen("é".repeat(40000)); // 80 KB UTF-8
  assertAllWritesBounded(host);
  assert.deepEqual(host.map.get(KEY).seen, []);
});
