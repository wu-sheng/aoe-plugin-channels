// Native approval and question cards in the bot DM (opt in: native_replies).
//
// Active only for a verified, connected, configured private DM route (D...)
// with exactly one allowed user. Adaptive delivery decides WHEN a blocked
// native request is due; post() then turns that reminder into an
// interactive card, or returns "fallback" so the plain reminder is used.
//
// Answers (a button, or a typed reply in the card's thread) are one-shot:
//   1. the event must match the card's team, channel, user, message ts and key;
//   2. the session must still be live and the request still exactly pending,
//      with the same fingerprint as when the card was posted;
//   3. the card is reserved ("busy") in storage BEFORE AoE is called, so a
//      double click, a replay or a worker restart can never answer twice;
//      after the write the stored reservation, card age, route and daemon
//      port are checked again, and anything changed releases it unsent;
//   4. an uncertain outcome is never retried;
//   5. only the call that moves a card to "done" rewrites it, so a late
//      stale check never overwrites another answer's outcome.
// Storage holds only the ref, key, route, Slack ts and a hash: no request,
// option or answer text.

import { createHash, randomBytes } from "node:crypto";

const STORE_KEY = "native-cards.v1";
const MAX_CARDS = 40;
const MAX_BYTES = 60_000;
const TTL_MS = 24 * 3600_000;
const KEY_RE = /^[0-9a-f]{24}$/;
const VALUE_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_TEXT = 4000;
const STATES = new Set(["posting", "open", "busy", "done"]);

const SKEW_MS = 60_000; // a card stamped further in the future than this is not trusted
const SHORT_RE = /^[A-Za-z0-9_-]{1,8}$/;

const TEXT = {
  ok: "Answered from Slack. The session received the response.",
  stale: "This request is no longer pending. Nothing was sent.",
  unknown: "AoE did not confirm this answer. It was not retried. Check the session in the AoE dashboard.",
  invalid: "That answer does not fit this request. Nothing was sent. Use a button, or reply with a valid answer.",
  handled: "This request was already answered or is being answered. Nothing else was sent.",
  failed: "AoE Channels could not check this request right now. Nothing was sent. Try again.",
  inactive: "This card could not be activated. Answer the request in the AoE dashboard.",
  expired: "This card has expired. Nothing was sent. Answer the request in the AoE dashboard.",
};

// The kind of answer that was sent, from the validated body only: never its options or text.
function outcomeOf(kind, body) {
  if (kind === "approval") {
    return { Allow: "Approved once", Deny: "Denied", Cancelled: "Cancelled" }[body?.decision] ?? null;
  }
  return { accept: "Answer submitted", decline: "Declined", cancel: "Cancelled" }[body?.action] ?? null;
}

const str = (v, max = 256) => typeof v === "string" && v.length > 0 && v.length <= max;

/** Within its lifetime, with a sane timestamp. */
const fresh = (r, t) => !!r && Number.isSafeInteger(r.at) && r.at <= t + SKEW_MS && t - r.at <= TTL_MS;

export const fingerprint = (request) => createHash("sha256").update(JSON.stringify(request)).digest("hex").slice(0, 32);

function validRef(r) {
  return !!r && str(r.sessionId) && str(r.nonce) && (r.kind === "approval" || r.kind === "question") && Number.isSafeInteger(r.createdAt);
}

function validRecord(r) {
  return (
    !!r && validRef({ sessionId: r.s, nonce: r.n, kind: r.k, createdAt: r.c }) &&
    str(r.t) && str(r.ch) && str(r.u) && (r.ts === null || str(r.ts, 64)) &&
    str(r.h, 64) && STATES.has(r.st) && Number.isFinite(r.at)
  );
}

const refOf = (r) => ({ sessionId: r.s, nonce: r.n, kind: r.k, createdAt: r.c });

export class NativeReplies {
  constructor({ host, channel, service, dashboard, now = Date.now, log = () => {}, modules, newKey }) {
    this.host = host;
    this.channel = channel;
    this.service = service;
    this.dashboard = dashboard;
    this.now = now;
    this.log = log;
    this.newKey = newKey ?? (() => randomBytes(12).toString("hex"));
    this.mods = modules ? Promise.resolve(modules) : null;
    this.state = null; // { cards: { key: record } } mirror of storage; null = reload
    this.chain = Promise.resolve();
  }

  #modules() {
    this.mods ??= Promise.all([import("./native-api.mjs"), import("./slack/native-card.mjs")]).then(
      ([api, card]) => ({ api, card }),
      () => {
        this.log("native reply modules unavailable");
        return null;
      },
    );
    return this.mods;
  }

  /** The single allowed user, or null. */
  #user() {
    const u = this.channel.allowedUsers;
    return u instanceof Set && u.size === 1 ? [...u][0] : null;
  }

  /** Opted in, with adaptive delivery on, on a verified and connected private DM route with one allowed user. */
  enabled() {
    const c = this.channel;
    const a = this.service.adaptive;
    return (
      this.service.config.nativeReplies === true &&
      (typeof a?.enabled !== "function" || a.enabled() === true) &&
      c.isConfigured() && str(c.channelId) && c.channelId.startsWith("D") && !!this.#user() &&
      c.authVerified === true && c.connected === true && str(this.dashboard?.path, 4096) &&
      typeof c.postNative === "function" && typeof c.updateNative === "function"
    );
  }

  #onRoute(team, channel) {
    return this.enabled() && this.channel.teamId === team && this.channel.channelId === channel;
  }

  #allowed(e) {
    return !!e && this.#onRoute(e.teamId, e.channelId) && e.userId === this.#user();
  }

  /** Serialize every read-modify-write of the card state. */
  #locked(fn) {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  async #cards() {
    if (!this.state) {
      const v = await this.host.storageGet(STORE_KEY); // throws: fail closed
      const cards = {};
      for (const [k, r] of Object.entries(v?.cards && typeof v.cards === "object" ? v.cards : {})) {
        if (KEY_RE.test(k) && validRecord(r)) cards[k] = r;
      }
      this.state = { cards };
    }
    return this.state.cards;
  }

  /** Prune (age, count, bytes; open cards last) and store. false on failure, memory then reloads. */
  async #save(cards) {
    const t = this.now();
    for (const [k, r] of Object.entries(cards)) if (!fresh(r, t)) delete cards[k];
    const order = Object.keys(cards).sort(
      (a, b) => (cards[a].st === "open") - (cards[b].st === "open") || cards[a].at - cards[b].at,
    );
    while (order.length > MAX_CARDS || (order.length && Buffer.byteLength(JSON.stringify({ cards })) > MAX_BYTES)) {
      delete cards[order.shift()];
    }
    try {
      await this.host.storageSet(STORE_KEY, { cards });
      return true;
    } catch {
      this.state = null;
      this.log("storing native card state failed");
      return false;
    }
  }

  #heading(label, kind) {
    const l = label || {};
    return (
      `AoE Channels — ${l.title || "(untitled session)"} (${l.tool || "agent"}, session ${l.shortId || ""}) ` +
      `is waiting for ${kind === "approval" ? "an approval" : "an answer"}`
    );
  }

  #link(sessionId) {
    const base = this.service.config.dashboardUrl;
    return base ? `${base}/desktop#/session/${encodeURIComponent(sessionId)}` : null;
  }

  /**
   * Post a card for a due native request. "posted", "uncertain" (a Slack
   * error after the request may have reached Slack: never re-posted), or
   * "fallback" (nothing posted: use the plain reminder).
   */
  async post(ref, sessionLabel, route) {
    try {
      if (!validRef(ref) || !route || !this.#onRoute(route.team, route.channel)) return "fallback";
      const m = await this.#modules();
      if (!m) return "fallback";
      const request = await m.api.loadRequest(this.dashboard.path, ref).catch(() => null);
      if (!request || !this.#onRoute(route.team, route.channel)) return "fallback";
      const key = this.newKey();
      if (!KEY_RE.test(key)) return "fallback";
      let card = null;
      try {
        card = m.card.buildCard(ref, request, key, this.#heading(sessionLabel, ref.kind), this.#link(ref.sessionId));
      } catch {
        card = null;
      }
      if (!card || typeof card.text !== "string" || !Array.isArray(card.blocks)) return "fallback";
      const userId = this.#user();
      const rec = {
        s: ref.sessionId, n: ref.nonce, k: ref.kind, c: ref.createdAt, t: route.team, ch: route.channel,
        u: userId, ts: null, h: fingerprint(request), st: "posting", at: this.now(),
      };
      const reserved = await this.#locked(async () => {
        const cards = await this.#cards();
        cards[key] = rec;
        return (await this.#save(cards)) && cards[key] === rec;
      }).catch(() => false);
      if (!reserved) return "fallback";
      if (!this.#onRoute(route.team, route.channel)) {
        await this.#drop(key);
        return "fallback";
      }
      let threadRef;
      try {
        ({ threadRef } = await this.channel.postNative({ teamId: route.team, channelId: route.channel, userId, text: card.text, blocks: card.blocks }));
      } catch {
        threadRef = null;
      }
      if (!str(threadRef, 64)) {
        this.log("posting native card failed; not retried");
        await this.#drop(key);
        return "uncertain";
      }
      const opened = await this.#locked(async () => {
        const cards = await this.#cards();
        const r = cards[key];
        if (!r || r.st !== "posting") return false;
        r.ts = threadRef;
        r.st = "open";
        return this.#save(cards);
      }).catch(() => false);
      if (!opened) await this.#update({ ...rec, ts: threadRef }, TEXT.inactive);
      return "posted";
    } catch {
      this.log("native card failed");
      return "uncertain";
    }
  }

  async #drop(key) {
    await this.#locked(async () => {
      const cards = await this.#cards();
      if (cards[key]) {
        delete cards[key];
        await this.#save(cards);
      }
    }).catch(() => {});
  }

  /** A button click from the adapter. */
  async handleAction(e) {
    if (!e || !KEY_RE.test(String(e.key)) || !str(e.value, 64) || !VALUE_RE.test(e.value) || !str(e.threadRef, 64)) return;
    if (!this.#allowed(e)) return;
    try {
      await this.#answer(e, e.key, { value: e.value, state: e.state }, true);
    } catch {
      this.log("native card action failed");
    }
  }

  /** A typed DM thread reply. true when the thread belongs to a card (then it is never routed elsewhere). */
  async handleThread(e) {
    if (!e || !str(e.threadRef, 64) || !this.#allowed(e)) return false;
    let key;
    try {
      key = await this.#locked(async () => {
        const cards = await this.#cards();
        return Object.keys(cards).find((k) => cards[k].ts === e.threadRef && cards[k].t === e.teamId && cards[k].ch === e.channelId) ?? null;
      });
    } catch {
      await this.#feedback(e, e.threadRef, TEXT.failed); // unknown: never route it elsewhere
      return true;
    }
    if (!key) return false;
    const text = typeof e.text === "string" ? e.text.trim() : "";
    try {
      if (!text || text.length > MAX_TEXT) await this.#feedback(e, e.threadRef, TEXT.invalid);
      else await this.#answer(e, key, { text });
    } catch {
      this.log("native card reply failed");
    }
    return true;
  }

  #matches(r, e) {
    return !!r && r.ts === e.threadRef && r.t === e.teamId && r.ch === e.channelId && r.u === e.userId;
  }

  async #answer(e, key, input, click = false) {
    const path = this.dashboard.path;
    const port = this.service.config.nativeRepliesPort;
    const rec = await this.#locked(async () => (await this.#cards())[key] ?? null).catch(() => undefined);
    if (rec === undefined) return this.#feedback(e, e.threadRef, TEXT.failed);
    if (!this.#matches(rec, e)) return; // unknown or foreign card: ignore
    if (click) this.service.adaptive?.noteSlack?.(this.now()); // a click on this card is Slack activity
    if (!fresh(rec, this.now())) return this.#feedback(e, rec.ts, TEXT.expired);
    if (rec.st !== "open") return this.#feedback(e, rec.ts, TEXT.handled);
    const m = await this.#modules();
    if (!m) return this.#feedback(e, rec.ts, TEXT.failed);
    const ref = refOf(rec);
    const sessions = await this.host.sessionsList().catch(() => null);
    if (!sessions) return this.#feedback(e, rec.ts, TEXT.failed);
    if (!sessions.some((s) => s && s.id === rec.s && this.service.isLive(s))) return this.#close(e, key, rec);
    let request;
    try {
      request = await m.api.loadRequest(path, ref);
    } catch {
      return this.#feedback(e, rec.ts, TEXT.failed);
    }
    if (!request || fingerprint(request) !== rec.h) return this.#close(e, key, rec);
    let body = null;
    try {
      body = m.card.parseAnswer(ref, request, key, input);
    } catch {
      body = null;
    }
    if (!body) {
      const message = input.value === "submit" && ref.kind === "question"
        ? "Nothing was sent. Check each menu and submit again, or type your answers in this thread using the field numbers."
        : TEXT.invalid;
      return this.#feedback(e, rec.ts, message);
    }
    // Unchanged, still allowed and in date: checked again after every await before AoE sees anything.
    const usable = (r) =>
      this.#matches(r, e) && r.h === rec.h && fresh(r, this.now()) && this.#allowed(e) &&
      this.dashboard?.path === path && this.service.config.nativeRepliesPort === port;
    // Reserve before AoE sees anything: from here on the card is never answered again.
    let mine = null;
    const reserved = await this.#locked(async () => {
      const cards = await this.#cards();
      const r = cards[key];
      if (!r || r.st !== "open") return "handled";
      if (!usable(r)) return fresh(r, this.now()) ? "failed" : "expired";
      r.st = "busy";
      if (!(await this.#save(cards))) return "failed";
      // The write may have pruned it, or the route, config or clock may have moved meanwhile.
      if (this.state?.cards[key] === r && r.st === "busy" && usable(r)) {
        mine = r;
        return "ok";
      }
      if (this.state?.cards[key] === r && r.st === "busy") {
        r.st = "open"; // nothing was sent: release it
        await this.#save(cards);
      }
      return "failed";
    }).catch(() => "failed");
    if (reserved !== "ok") return this.#feedback(e, rec.ts, TEXT[reserved]);
    // Other tasks may have run while the lock settled.
    if (!(this.state?.cards[key] === mine && mine.st === "busy" && usable(mine))) {
      await this.#release(key, rec);
      return this.#feedback(e, rec.ts, TEXT.failed);
    }
    let outcome;
    try {
      outcome = await m.api.resolveRequest(path, ref, body, { port });
    } catch {
      outcome = "unknown";
    }
    if (!["ok", "stale", "invalid"].includes(outcome)) outcome = "unknown";
    if (outcome === "invalid") {
      // AoE rejected it without effect: the request stays pending, reopen the card.
      await this.#release(key, rec);
      return this.#feedback(e, rec.ts, TEXT.invalid);
    }
    await this.#mark(key, rec, "busy");
    const sent = outcome === "ok" ? outcomeOf(ref.kind, body) : null;
    await this.#update(rec, sent ? `Answered from Slack: ${sent}. The session received the response.` : TEXT[outcome], outcome === "unknown");
  }

  /** busy -> open: nothing reached AoE. If the write fails the card stays busy (fail closed). */
  async #release(key, rec) {
    await this.#locked(async () => {
      const cards = await this.#cards();
      if (cards[key]?.st === "busy" && cards[key].ts === rec.ts) {
        cards[key].st = "open";
        await this.#save(cards);
      }
    }).catch(() => {});
  }

  /** busy|open -> done when the card is still in that state. true when this call made the change. */
  async #mark(key, rec, from) {
    return this.#locked(async () => {
      const cards = await this.#cards();
      const r = cards[key];
      if (!r || r.ts !== rec.ts || r.st !== from) return false;
      r.st = "done";
      await this.#save(cards);
      return true;
    }).catch(() => false);
  }

  /** The request is gone. Close the card unless another answer already owns it. */
  async #close(e, key, rec) {
    if (await this.#mark(key, rec, "open")) return this.#update(rec, TEXT.stale);
    return this.#feedback(e, rec.ts, TEXT.handled);
  }

  /** Replace the card's buttons with an outcome, keeping the session's short ID (and the dashboard link on a problem). */
  async #update(rec, text, link = false) {
    if (!this.#onRoute(rec.t, rec.ch)) return;
    const id = rec.s.slice(0, 8);
    const url = link || text === TEXT.inactive ? this.#link(rec.s) : null;
    const body =
      `AoE Channels — session ${SHORT_RE.test(id) ? id : "(unknown)"}: ${text}` + (url ? ` Open the session: ${url}` : "");
    try {
      await this.channel.updateNative({ teamId: rec.t, channelId: rec.ch, userId: rec.u, threadRef: rec.ts, text: body });
    } catch {
      this.log("updating native card failed");
    }
  }

  async #feedback(e, threadRef, text) {
    if (!this.#allowed(e) || typeof this.channel.postDM !== "function") return;
    try {
      await this.channel.postDM({ teamId: e.teamId, channelId: e.channelId, userId: e.userId, text, threadRef });
    } catch {
      this.log("native card feedback failed");
    }
  }
}
