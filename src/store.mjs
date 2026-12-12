// Bounded, durable correlation + dedup + expiry over plugin.storage.
//
// plugin.storage gives 64 keys / 256-byte keys / 64 KiB values. We keep all
// state under ONE key as a single JSON document, and bound it two ways: a
// configurable max number of live questions, and a hard byte ceiling well
// under 64 KiB (exact UTF-8 size) enforced on EVERY write. Oldest questions are
// evicted first, then oldest seen event ids if still needed.
//
// A correlation is bound to its channel (the team + channel it was posted in),
// not just its thread reference, so reconfiguring the plugin to a different
// workspace or channel never routes a reply into, or out of, an old thread.
// "thread_ref" is whatever opaque string the channel adapter uses to tie a
// reply back to a question (a Slack thread_ts, say).

import { randomBytes } from "node:crypto";

const STATE_KEY = "state.v1";
const MAX_VALUE_BYTES = 60000; // safety margin under the host's 64 KiB cap.
const SEEN_MAX = 400; // recent inbound event ids kept for dedup.

// Explicit DM conversation threads (a Slack user chose a session to talk to).
// Kept under their own key, separate from ordinary questions, so they are
// durable: no question TTL, no eviction by ordinary question pressure. Bounded
// to the most recently opened DM_MAX_ENTRIES and DM_MAX_BYTES. Only routing
// identifiers and timestamps are stored, never message content.
const DM_KEY = "dm.v1";
export const DM_MAX_ENTRIES = 150;
export const DM_MAX_BYTES = 60000;
const DM_FIELD_MAX = 256; // per identifier, keeps every record small and bounded.

/** bindDM refused: the question ID or thread is already bound differently. */
export class DMConflictError extends Error {}

function dmField(name, v) {
  if (typeof v !== "string" || v.length === 0 || v.length > DM_FIELD_MAX) {
    throw new TypeError(`bindDM: ${name} must be a non-empty string of at most ${DM_FIELD_MAX} chars`);
  }
  return v;
}

function validDMRecord(rec) {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return false;
  for (const k of ["session_id", "team_id", "channel_id", "thread_ref", "dm_user_id"]) {
    if (typeof rec[k] !== "string" || rec[k].length === 0 || rec[k].length > DM_FIELD_MAX) return false;
  }
  return Number.isFinite(rec.created_at) && Number.isFinite(rec.opened_at);
}

const sameThread = (a, b) =>
  a.team_id === b.team_id && a.channel_id === b.channel_id && a.thread_ref === b.thread_ref;

export function newQuestionId() {
  return "q_" + randomBytes(6).toString("hex");
}

export class CorrelationStore {
  /**
   * @param {import("./host.mjs").Host} host
   * @param {() => number} now epoch-ms clock (injectable for tests)
   */
  constructor(host, now = Date.now) {
    this.host = host;
    this.now = now;
    this.state = { questions: {}, seen: [] };
    this.seenSet = new Set();
    this.loaded = false;
    this.dm = {}; // questionId -> DM thread record (key DM_KEY).
    this.dmLoaded = false;
    this.tail = Promise.resolve(); // serializes load/mutate/persist.
  }

  /** Run `fn` with exclusive access to the state, persisting any change. */
  #withLock(fn) {
    const run = async () => {
      await this.#ensureLoaded();
      return fn();
    };
    const next = this.tail.then(run, run);
    // Keep the chain alive regardless of individual failures.
    this.tail = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  async #ensureLoaded() {
    if (this.loaded) return;
    // A real storage error must NOT be mistaken for empty state (which would
    // silently wipe correlations); let it propagate so the caller fails and
    // retries, and we try loading again next time. A missing key is not an
    // error: the host returns a null value.
    const stored = await this.host.storageGet(STATE_KEY);
    if (stored && typeof stored === "object") {
      this.state = {
        questions:
          stored.questions && typeof stored.questions === "object" ? stored.questions : {},
        seen: Array.isArray(stored.seen) ? stored.seen.slice(-SEEN_MAX) : [],
      };
    } else {
      this.state = { questions: {}, seen: [] };
    }
    this.seenSet = new Set(this.state.seen);
    this.loaded = true;
  }

  /**
   * Load DM threads. Like the main state, a read error propagates (never
   * treated as empty) and is retried on the next call. Malformed records are
   * dropped; if stored data somehow binds one thread twice, the earliest
   * binding wins so a thread is never silently rebound.
   */
  async #ensureDMLoaded() {
    if (this.dmLoaded) return;
    const stored = await this.host.storageGet(DM_KEY);
    const raw =
      stored && typeof stored === "object" && stored.threads && typeof stored.threads === "object"
        ? stored.threads
        : {};
    const entries = Object.entries(raw)
      .filter(([, rec]) => validDMRecord(rec))
      .sort((a, b) => a[1].created_at - b[1].created_at);
    const dm = {};
    const kept = [];
    for (const [id, rec] of entries) {
      if (kept.some((r) => sameThread(r, rec))) continue;
      dm[id] = { ...rec };
      kept.push(rec);
    }
    this.dm = dm;
    this.dmLoaded = true;
  }

  /** Evict least recently opened DM threads until within count and bytes. */
  #boundDM(keep) {
    const ids = Object.keys(this.dm)
      .filter((id) => id !== keep) // the record just opened is the newest; never evict it.
      .sort((a, b) => this.dm[a].opened_at - this.dm[b].opened_at);
    if (keep !== undefined && Object.hasOwn(this.dm, keep)) ids.push(keep);
    while (ids.length > DM_MAX_ENTRIES) delete this.dm[ids.shift()];
    while (ids.length > 0 && Buffer.byteLength(JSON.stringify({ threads: this.dm }), "utf8") > DM_MAX_BYTES) {
      delete this.dm[ids.shift()];
    }
  }

  /** Persist DM threads; on a failed write, memory rolls back to `before`. */
  async #persistDM(before, keep) {
    this.#boundDM(keep);
    try {
      await this.host.storageSet(DM_KEY, { threads: this.dm });
    } catch (err) {
      this.dm = before;
      throw err;
    }
  }

  #dmLookupById(questionId) {
    const rec = Object.hasOwn(this.dm, questionId) ? this.dm[questionId] : null;
    return rec ? { questionId, ...rec } : null;
  }

  #pruneExpiredAndCount(maxQuestions) {
    const q = this.state.questions;
    const t = this.now();
    for (const [id, rec] of Object.entries(q)) {
      if (rec.expires_at <= t) delete q[id];
    }
    const ids = Object.keys(q);
    if (ids.length > maxQuestions) {
      ids.sort((a, b) => q[a].created_at - q[b].created_at);
      for (const id of ids.slice(0, ids.length - maxQuestions)) delete q[id];
    }
  }

  /**
   * Keep the UTF-8 serialized document at or under MAX_VALUE_BYTES on every
   * write. Sizes are exact: the document is
   *   {"questions":{<k>:<v>,...},"seen":[<id>,...]}
   * so its byte length is the empty skeleton plus each entry's own JSON bytes
   * plus one comma between entries. We measure each entry once, then evict
   * oldest questions first and, only if still over, oldest seen ids.
   */
  #enforceBytes() {
    const q = this.state.questions;
    const seen = this.state.seen;
    const bytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");

    const qEntries = Object.entries(q).map(([id, rec]) => ({
      id,
      at: Number(rec?.created_at) || 0,
      size: bytes(id) + 1 + bytes(rec), // "key":value
    }));
    const seenSizes = seen.map(bytes);

    let total = bytes({ questions: {}, seen: [] });
    for (const e of qEntries) total += e.size;
    for (const n of seenSizes) total += n;
    total += Math.max(0, qEntries.length - 1) + Math.max(0, seen.length - 1);
    if (total <= MAX_VALUE_BYTES) return;

    qEntries.sort((a, b) => a.at - b.at);
    let qLeft = qEntries.length;
    for (const e of qEntries) {
      if (total <= MAX_VALUE_BYTES) break;
      delete q[e.id];
      qLeft -= 1;
      total -= e.size + (qLeft > 0 ? 1 : 0);
    }

    let drop = 0;
    let sLeft = seen.length;
    while (total > MAX_VALUE_BYTES && drop < seen.length) {
      sLeft -= 1;
      total -= seenSizes[drop] + (sLeft > 0 ? 1 : 0);
      this.seenSet.delete(seen[drop]);
      drop += 1;
    }
    if (drop > 0) this.state.seen = seen.slice(drop);
  }

  async #persist() {
    this.state.seen = Array.from(this.seenSet).slice(-SEEN_MAX);
    this.#enforceBytes();
    await this.host.storageSet(STATE_KEY, this.state);
  }

  /** Record a question->session correlation bound to its team + channel. */
  addQuestion({ questionId, sessionId, teamId, channelId, threadRef, ttlMs, maxQuestions }) {
    return this.#withLock(async () => {
      const t = this.now();
      this.state.questions[questionId] = {
        session_id: sessionId,
        team_id: teamId,
        channel_id: channelId,
        thread_ref: threadRef,
        created_at: t,
        expires_at: t + ttlMs,
      };
      this.#pruneExpiredAndCount(maxQuestions);
      await this.#persist();
    });
  }

  /** Live (non-expired) record for a question, or null. */
  getQuestion(questionId) {
    return this.#withLock(async () => {
      await this.#ensureDMLoaded();
      const dmRec = this.#dmLookupById(questionId);
      if (dmRec) return dmRec; // DM threads never expire by question TTL.
      const rec = this.state.questions[questionId];
      if (!rec) return null;
      if (rec.expires_at <= this.now()) {
        delete this.state.questions[questionId];
        await this.#persist();
        return null;
      }
      return { questionId, ...rec };
    });
  }

  /**
   * Live record whose thread_ref matches AND whose bound team + channel match
   * the given ones, or null. The team/channel check stops a reply in a
   * reconfigured workspace or channel from matching an old thread.
   */
  findByThreadRef(threadRef, { teamId, channelId }) {
    return this.#withLock(async () => {
      await this.#ensureDMLoaded();
      for (const [id, rec] of Object.entries(this.dm)) {
        if (rec.thread_ref === threadRef && rec.team_id === teamId && rec.channel_id === channelId) {
          return { questionId: id, ...rec };
        }
      }
      const t = this.now();
      for (const [id, rec] of Object.entries(this.state.questions)) {
        if (rec.thread_ref !== threadRef) continue;
        if (rec.team_id !== teamId || rec.channel_id !== channelId) continue;
        if (rec.expires_at <= t) {
          delete this.state.questions[id];
          await this.#persist();
          return null;
        }
        return { questionId: id, ...rec };
      }
      return null;
    });
  }

  /**
   * Mark an inbound event id processed. Returns true if it is new (process it),
   * false if already seen (a duplicate/retry — drop it). Call this only once an
   * event is known to correlate, so uncorrelated noise never fills the ring.
   */
  markSeen(eventId) {
    return this.#withLock(async () => {
      if (this.seenSet.has(eventId)) return false;
      this.seenSet.add(eventId);
      if (this.seenSet.size > SEEN_MAX) {
        const first = this.seenSet.values().next().value;
        this.seenSet.delete(first);
      }
      await this.#persist();
      return true;
    });
  }

  /**
   * Drop every correlation for a session (lifecycle cleanup), including its DM
   * threads. Ordinary questions are cleared first, so a DM storage failure
   * still removes them; the DM error is then rethrown.
   */
  dropSession(sessionId) {
    return this.#withLock(async () => {
      let changed = false;
      for (const [id, rec] of Object.entries(this.state.questions)) {
        if (rec.session_id === sessionId) {
          delete this.state.questions[id];
          changed = true;
        }
      }
      if (changed) await this.#persist();
      await this.#ensureDMLoaded();
      const before = { ...this.dm };
      let dmChanged = false;
      for (const [id, rec] of Object.entries(this.dm)) {
        if (rec.session_id === sessionId) {
          delete this.dm[id];
          dmChanged = true;
        }
      }
      if (dmChanged) await this.#persistDM(before);
      return changed || dmChanged;
    });
  }

  /**
   * Durably bind a Slack thread (threadRef = root ts) in team/channel to a
   * session, for an explicit user-chosen DM conversation. The record has no
   * TTL and is not evicted by ordinary questions; only the newest
   * DM_MAX_ENTRIES opened threads (and DM_MAX_BYTES) are kept.
   *
   * Binding is unique and never rebinds: if the question ID or the
   * team/channel/thread is already bound to anything different (including a
   * live ordinary question), this throws DMConflictError and changes nothing.
   * Repeating an identical bind is idempotent and refreshes opened_at.
   * Resolves to the stored record. A failed write leaves state unchanged.
   */
  async bindDM({ questionId, sessionId, teamId, channelId, userId, threadRef } = {}) {
    const want = {
      session_id: dmField("sessionId", sessionId),
      team_id: dmField("teamId", teamId),
      channel_id: dmField("channelId", channelId),
      thread_ref: dmField("threadRef", threadRef),
      dm_user_id: dmField("userId", userId),
    };
    dmField("questionId", questionId);
    return this.#withLock(async () => {
      await this.#ensureDMLoaded();
      const t = this.now();
      const existing = Object.hasOwn(this.dm, questionId) ? this.dm[questionId] : null;
      if (existing) {
        for (const k of Object.keys(want)) {
          if (existing[k] !== want[k]) {
            throw new DMConflictError(`question ${questionId} is already bound to a different DM thread`);
          }
        }
      }
      for (const [id, rec] of Object.entries(this.dm)) {
        if (id !== questionId && sameThread(rec, want)) {
          throw new DMConflictError("this Slack thread is already bound to another DM conversation");
        }
      }
      for (const [id, rec] of Object.entries(this.state.questions)) {
        if (rec.expires_at <= t) continue;
        const idClash = id === questionId;
        const threadClash = sameThread(rec, want);
        if (!idClash && !threadClash) continue;
        if (!idClash || !threadClash || rec.session_id !== want.session_id) {
          throw new DMConflictError("question ID or Slack thread is already bound to another question");
        }
      }
      const before = { ...this.dm };
      this.dm[questionId] = { ...want, created_at: existing ? existing.created_at : t, opened_at: t };
      await this.#persistDM(before, questionId);
      return this.#dmLookupById(questionId);
    });
  }

  /** Test/introspection helper: count of DM threads held. */
  dmSize() {
    return this.#withLock(async () => {
      await this.#ensureDMLoaded();
      return Object.keys(this.dm).length;
    });
  }

  /** Test/introspection helper: count of live questions. */
  size() {
    return this.#withLock(async () => Object.keys(this.state.questions).length);
  }
}

// ---- Dashboard-first pending asks ----
//
// Questions held back from Slack while the dashboard wait runs. Kept under a
// separate key with a small budget so they can never crowd out correlations.
// One record per session at most (enforced by the caller under this lock).
// Record: { session_id, team_id, channel_id, question, created_at, deadline,
//           baseline, attempts, posting_at? }

const PENDING_KEY = "pending.v1";
export const PENDING_MAX_BYTES = 16000;
export const PENDING_MAX_ENTRIES = 32;
export const PENDING_MAX_QUESTION_BYTES = 3000;

export class PendingFullError extends Error {}

export class PendingStore {
  /** @param {import("./host.mjs").Host} host */
  constructor(host) {
    this.host = host;
    this.items = {};
    this.loaded = false;
    this.tail = Promise.resolve();
  }

  /**
   * Run `fn(items)` exclusively. If it changed the records they are persisted;
   * over-budget changes or a failed write are rolled back and rethrown
   * (PendingFullError for the budget), so memory never diverges from storage.
   */
  transact(fn) {
    const run = async () => {
      if (!this.loaded) {
        const stored = await this.host.storageGet(PENDING_KEY);
        this.items = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
        this.loaded = true;
      }
      const before = JSON.stringify(this.items);
      let result;
      try {
        result = await fn(this.items);
      } catch (err) {
        this.items = JSON.parse(before);
        throw err;
      }
      const after = JSON.stringify(this.items);
      if (after !== before) {
        if (
          Buffer.byteLength(after, "utf8") > PENDING_MAX_BYTES ||
          Object.keys(this.items).length > PENDING_MAX_ENTRIES
        ) {
          this.items = JSON.parse(before);
          throw new PendingFullError("pending budget exceeded");
        }
        try {
          await this.host.storageSet(PENDING_KEY, this.items);
        } catch (err) {
          this.items = JSON.parse(before);
          throw err;
        }
      }
      return result;
    };
    const next = this.tail.then(run, run);
    this.tail = next.then(
      () => {},
      () => {},
    );
    return next;
  }
}
