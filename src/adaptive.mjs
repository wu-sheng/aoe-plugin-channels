// Adaptive global delivery (dashboard_activity_window_seconds > 0).
//
// Decides, across all sessions at once, whether the human is best reached in
// Slack right now. Inputs, all timestamps in epoch ms:
//   - the desktop state file {mode, online, webAt, updatedAt} (stale > 35 s = unknown)
//   - the AoE dashboard's own activity time and its pending native requests
//     (readNative from ./native.mjs, read-only)
//   - the last Slack message by an allowed user in the configured channel
//
// Policies:
//   immediate  Leaving, offline, or Slack is the most recent explicit activity
//   strong     online, dashboard activity within the window, newer than Slack
//   immediate  also: desktop autoLeave:true and that window has expired
//   wait       weak (online, no recent activity) or unknown: the v0.2 wait
//
// One non-overlapping poll loop runs only while the feature is enabled and
// Slack is configured. Each tick re-evaluates held questions (via the
// service) and sends at most ONE plain reminder per still-blocked native
// request. Each due request is revalidated on its own (route, connection,
// session, still pending) and only then recorded in storage, immediately
// before its post (at most once, across restarts). A request that was not
// attempted is never marked, so a disconnect or a transient read failure only
// postpones it. With native_replies on a private DM, the reminder becomes an
// interactive card (./native-replies.mjs) when possible.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

export const POLL_MS = 5000;
export const STALE_MS = 35_000;
const ACTIVITY_KEY = "activity.v1";
const NATIVE_KEY = "native.v1";
const NATIVE_MAX = 200;
const REMIND_PER_TICK = 3; // never burst Slack: the rest wait for later polls
const MAX_STATE_BYTES = 4096;

export function desktopStatePath() {
  return join(homedir(), ".local", "state", "remote-dev-desktop", "channels.json");
}

/** Parse the desktop state; null when absent, malformed or stale. */
export async function readDesktopState(path, nowMs) {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return null;
  }
  if (raw.length > MAX_STATE_BYTES) return null;
  let o;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object") return null;
  if (o.mode !== "auto" && o.mode !== "leaving") return null;
  if (typeof o.online !== "boolean") return null;
  const updatedAt = Number(o.updatedAt);
  if (!Number.isFinite(updatedAt) || Math.abs(nowMs - updatedAt) > STALE_MS) return null;
  const webAt = Number(o.webAt);
  const desk = { mode: o.mode, online: o.online, webAt: Number.isFinite(webAt) && webAt > 0 ? webAt : 0 };
  // Optional (desktop 0.6+): forward to Slack once the dashboard window expires.
  // Only an explicit true is kept; the key is omitted otherwise (older behavior).
  if (o.autoLeave === true) desk.autoLeave = true;
  return desk;
}

/** Pure policy decision. */
export function classify({ desk, nativeWebAt = 0, slackAt = 0, now, webWindowMs, slackWindowMs }) {
  if (desk && (desk.mode === "leaving" || !desk.online)) return "immediate";
  const webAt = Math.max(desk?.webAt || 0, nativeWebAt || 0);
  if (slackAt > 0 && now - slackAt < slackWindowMs && slackAt >= webAt) return "immediate";
  if (desk && webAt > 0 && now - webAt < webWindowMs) return "strong";
  // Auto-leave countdown: the window since the last dashboard input expired.
  // Without any dashboard timestamp the weak/unknown rules stay in force.
  if (desk?.autoLeave === true && webAt > 0 && webWindowMs > 0 && now - webAt >= webWindowMs) return "immediate";
  return "wait";
}

/**
 * Due time for a blocking item (blocking ask or native request): the long
 * timeout when strong at creation or now, otherwise the ordinary wait.
 */
export function blockingDueAt({ createdAt, strongAtCreation, policy, waitMs, blockMs }) {
  if (policy === "immediate") return -Infinity;
  return createdAt + (strongAtCreation || policy === "strong" ? blockMs : waitMs);
}

export class Adaptive {
  constructor({ host, channel, service, dashboard, now, timers, log, statePath, readNative }) {
    this.host = host;
    this.channel = channel;
    this.service = service;
    this.dashboard = dashboard;
    this.now = now;
    this.timers = timers;
    this.log = log;
    this.statePath = statePath ?? desktopStatePath();
    this.nativeLoad = readNative ? Promise.resolve(readNative) : null;
    this.slackAt = 0;
    this.nativeWebAt = 0;
    // { team_id, channel_id, floor, sent: {key: createdAt}, seen: {key: 1 = strong at first sight, 0 = not} }
    // floor: createdAt at or below which requests count as handled (evicted or pre-route-change).
    this.native = null;
    this.gen = 0; // bumped on route change: in-flight reminders for the old route are dropped
    this.loaded = null;
    this.nativeDirty = false; // in-memory reminder state differs from storage: write it next tick
    this.timer = null;
    this.running = null;
    this.again = false;
    this.active = false;
    this.route = null;
    service.adaptive = this;
    channel.onActivity?.((ts) => this.noteSlack(ts));
  }

  get config() {
    return this.service.config;
  }

  enabled() {
    const n = Number(this.config.dashboardActivityWindowSeconds);
    return (
      Number.isInteger(n) &&
      n > 0 &&
      this.channel.isConfigured() &&
      this.channel.authVerified !== false && // never mark reminders sent that cannot be posted
      this.service.pending !== null
    );
  }

  /** Adaptive on but Slack's Socket Mode is down. undefined (fakes) counts as up. */
  slackDown() {
    return this.enabled() && this.channel.connected === false;
  }

  #route() {
    return { team: this.channel.teamId, channel: this.channel.channelId };
  }

  #reader() {
    this.nativeLoad ??= import("./native.mjs").then(
      (m) => (typeof m.readNative === "function" ? m.readNative : null),
      () => {
        this.log("native dashboard reader unavailable");
        return null;
      },
    );
    return this.nativeLoad;
  }

  async #load() {
    this.loaded ??= (async () => {
      // Route and generation are fixed for this load: a route change while it
      // is in flight discards its results (sync starts a fresh load).
      const gen = this.gen;
      const r = this.#route();
      const a = await this.host.storageGet(ACTIVITY_KEY).catch(() => null);
      if (gen !== this.gen) return;
      if (a && a.team_id === r.team && a.channel_id === r.channel && Number.isFinite(a.at)) {
        this.slackAt = Math.max(this.slackAt, a.at);
      }
      let n;
      try {
        n = await this.host.storageGet(NATIVE_KEY);
      } catch {
        if (gen !== this.gen) return;
        // Unknown is not empty: no reminders until state reads back.
        this.native = null;
        this.loaded = null;
        this.log("reading reminder state failed; reminders paused");
        return;
      }
      if (gen !== this.gen) return;
      const obj = (v) => (v && typeof v === "object" ? v : {});
      const st = { team_id: r.team, channel_id: r.channel, floor: Number(n?.floor) || 0, sent: obj(n?.sent), seen: obj(n?.seen) };
      if (n && (n.team_id !== r.team || n.channel_id !== r.channel)) {
        // Requests from before the route change belong to the old route: never remind them here.
        Object.assign(st, { floor: this.now(), sent: {}, seen: {} });
      }
      this.native = st;
      this.nativeDirty = false;
    })();
    return this.loaded;
  }

  /** Start or stop the poll loop to match the current configuration. */
  sync() {
    const want = this.enabled();
    const route = `${this.channel.teamId}\0${this.channel.channelId}`;
    if (want && this.route !== route) {
      this.route = route;
      this.loaded = null; // Slack activity and reminder state are route-scoped: reload them
      this.slackAt = 0;
      this.native = null;
      this.gen++;
    }
    if (want && !this.active) {
      this.active = true;
      this.#arm(0);
    } else if (!want && this.active) {
      this.stop();
    }
  }

  stop() {
    this.active = false;
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  #arm(ms) {
    if (!this.active) return;
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.kick();
    }, ms);
    this.timer?.unref?.();
  }

  /** Run a tick now (coalesced; never two at once), then re-arm the poll. */
  kick() {
    if (!this.active) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        try {
          await this.#tick();
        } catch {
          this.log("adaptive tick failed");
        }
      } while (this.again && this.active);
    })().finally(() => {
      this.running = null;
      this.#arm(POLL_MS);
    });
    return this.running;
  }

  /** A Slack message by an allowed user at Slack time tsMs. */
  noteSlack(tsMs) {
    if (!this.active) return;
    const at = Math.min(tsMs, this.now());
    // The adapter filtered this event against the route current right now.
    const gen = this.gen;
    const r = this.#route();
    (async () => {
      await this.#load();
      if (!this.#sameRoute(gen, r)) return; // route changed meanwhile: old-route activity
      if (!(at > this.slackAt)) return; // duplicate or delayed event
      this.slackAt = at;
      await this.host.storageSet(ACTIVITY_KEY, { team_id: r.team, channel_id: r.channel, at }).catch(() => {
        this.log("storing Slack activity failed");
      });
      await this.kick();
    })().catch(() => this.log("Slack activity handling failed"));
  }

  async #observe({ withNative = true } = {}) {
    await this.#load();
    let sessions = null;
    let native = null;
    if (withNative) {
      try {
        sessions = await this.host.sessionsList();
      } catch {
        sessions = null;
      }
      const live = sessions?.filter((s) => this.service.isLive(s)).map((s) => String(s.id)) ?? [];
      const read = live.length ? await this.#reader() : null;
      if (read && this.dashboard?.path) {
        try {
          native = await read(this.dashboard.path, live, this.now());
        } catch {
          native = null;
        }
        if (native && Number.isFinite(native.webAt)) this.nativeWebAt = Math.max(this.nativeWebAt, native.webAt);
      }
    }
    // Read the clock after all I/O, so the policy and its callers agree on "now".
    const desk = await readDesktopState(this.statePath, this.now());
    const t = this.now();
    const policy = classify({
      desk,
      nativeWebAt: this.nativeWebAt,
      slackAt: this.slackAt,
      now: t,
      webWindowMs: this.config.dashboardActivityWindowSeconds * 1000,
      slackWindowMs: this.config.slackActivityWindowSeconds * 1000,
    });
    return { t, policy, sessions, native };
  }

  /**
   * Inputs the desktop needs to run the same auto-leave countdown, for the
   * Slack status file. null unless adaptive delivery is enabled; Slack
   * activity is route-scoped (cleared on a route change by sync).
   */
  statusSnapshot() {
    if (!this.active || !this.enabled()) return null;
    const ms = (sec) => {
      const n = Number(sec);
      return Number.isInteger(n) && n > 0 ? n * 1000 : 0;
    };
    const at = (v) => (Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0);
    return {
      webWindowMs: ms(this.config.dashboardActivityWindowSeconds),
      nativeWebAt: at(this.nativeWebAt),
      slackAt: at(this.slackAt),
      slackWindowMs: ms(this.config.slackActivityWindowSeconds),
    };
  }

  /** Current policy, refreshed (used at ask time). */
  async policy() {
    return (await this.#observe()).policy;
  }

  #sameRoute(gen, route) {
    const r = this.#route();
    return gen === this.gen && r.team === route.team && r.channel === route.channel;
  }

  async #tick() {
    if (!this.enabled()) return;
    if (this.slackDown()) return; // no polling, no reminders, holds untouched until reconnect
    const gen = this.gen;
    const route = this.#route();
    const obs = await this.#observe();
    // Observed under an older route: its policy and reminder state are stale. The next tick redoes it.
    if (!this.#sameRoute(gen, route)) return;
    await this.service.evaluateHeld(obs.policy);
    if (!this.#sameRoute(gen, route)) return;
    const st = this.native;
    if (st && obs.native && obs.sessions && Array.isArray(obs.native.pending)) await this.#remind(obs, gen, route, st);
  }

  /** Persist reminder state for (gen, route) only; never write an old route's state over a new one. */
  async #save(gen, route, st) {
    if (!this.#sameRoute(gen, route) || this.native !== st) return false;
    try {
      await this.host.storageSet(NATIVE_KEY, st);
      return true;
    } catch {
      return false;
    }
  }

  #key(sessionId, nonce) {
    return createHash("sha256").update(`${sessionId}\0${nonce}`).digest("hex").slice(0, 24);
  }

  /** Still the same route, generation and enabled; this session still live and this nonce still pending. */
  async #stillDue(gen, route, st, d) {
    if (!this.#gate(gen, route, st)) return null;
    const sessions = await this.host.sessionsList().catch(() => null);
    if (!sessions?.some((s) => String(s.id) === d.sessionId && this.service.isLive(s))) return null;
    const read = await this.#reader();
    const now = this.now();
    const n = read ? await read(this.dashboard.path, [d.sessionId], now).catch(() => null) : null;
    if (!n?.pending?.some((p) => p && p.sessionId === d.sessionId && p.nonce === d.nonce)) return null;
    if (!this.#gate(gen, route, st)) return null;
    return { sessions, now };
  }

  /** Same route, generation and state; enabled and connected. */
  #gate(gen, route, st) {
    return this.#sameRoute(gen, route) && this.native === st && this.enabled() && !this.slackDown();
  }

  async #remind({ t, policy, sessions, native }, gen, route, st) {
    const waitMs = this.config.dashboardWaitSeconds * 1000;
    const blockMs = this.config.blockingQuestionTimeoutSeconds * 1000;
    const ancientMs = Math.max(2 * blockMs, 3_600_000);
    const live = new Set(sessions.filter((s) => this.service.isLive(s)).map((s) => String(s.id)));
    let changed = this.nativeDirty === true; // an earlier write failed: retry it
    const current = new Set();
    const due = [];
    const items = native.pending.filter((i) => i && typeof i.nonce === "string" && i.nonce);
    items.sort((a, b) => Number(a.createdAt) - Number(b.createdAt));
    for (const item of items) {
      const sessionId = String(item.sessionId ?? "");
      const createdAt = Number(item.createdAt);
      if (!live.has(sessionId) || !Number.isFinite(createdAt)) continue;
      if (t - createdAt > ancientMs) continue; // never flood old requests (first run, restarts)
      if (createdAt <= st.floor) continue; // evicted, or seen under an old route
      const k = this.#key(sessionId, item.nonce);
      current.add(k);
      if (k in st.sent) continue;
      if (!(k in st.seen) && Object.keys(st.seen).length < NATIVE_MAX) {
        st.seen[k] = policy === "strong" ? 1 : 0;
        changed = true;
      } else if (st.seen[k] === 0 && policy === "strong") {
        st.seen[k] = 1; // sticky: once strong, the long timeout applies even if presence turns weak
        changed = true;
      }
      const strong = k in st.seen ? st.seen[k] === 1 : policy === "strong";
      const at = blockingDueAt({ createdAt, strongAtCreation: strong, policy, waitMs, blockMs });
      if (t >= at && due.length < REMIND_PER_TICK) due.push({ k, sessionId, nonce: item.nonce, createdAt, kind: item.kind });
    }
    // Bound state: forget requests no longer pending, and old sent markers.
    for (const k of Object.keys(st.seen)) if (!current.has(k)) (delete st.seen[k], (changed = true));
    for (const [k, at] of Object.entries(st.sent)) if (t - at > ancientMs) (delete st.sent[k], (changed = true));
    this.#evict(st);
    if (changed) {
      if (!(await this.#save(gen, route, st))) {
        // Unrecorded seen state could shorten a deadline after a restart: send nothing now.
        if (this.native === st) this.nativeDirty = true;
        this.log("storing reminder state failed; reminders skipped");
        return;
      }
      this.nativeDirty = false;
    }
    for (const d of due) {
      // Fresh per-item validation: earlier awaits (storage, slow posts) may have
      // outlived the connection, route or request. Not due now = untouched, retried later.
      const ok = await this.#stillDue(gen, route, st, d);
      if (!ok) continue;
      if (d.k in st.sent) continue;
      const snap = { sent: { ...st.sent }, seen: { ...st.seen }, floor: st.floor };
      const undo = () => Object.assign(st, snap);
      st.sent[d.k] = d.createdAt;
      delete st.seen[d.k];
      this.#evict(st);
      // Recorded before the post: an ambiguous post failure is never retried.
      if (!(await this.#save(gen, route, st))) {
        if (this.native === st) undo();
        this.log("storing reminder state failed; reminders skipped");
        return;
      }
      if (!this.#gate(gen, route, st)) {
        // Disconnected or rerouted during the write: undo, so it is attempted later.
        // Under an old route the state is discarded anyway (the new route's floor covers it).
        if (this.native === st) {
          undo();
          // Nothing was posted. Until the undo is stored the marker stands, so a restart skips it (at most once).
          if (!(await this.#save(gen, route, st)) && this.native === st) this.nativeDirty = true;
        }
        continue;
      }
      const sessionLabel = this.service.labelFor(ok.sessions, d.sessionId);
      const kind = d.kind === "approval" ? "approval" : "question";
      // Opted-in DM: an interactive card instead. Only "fallback" (nothing
      // posted) falls through to the plain reminder; an uncertain card post
      // is never followed by a second message.
      const cards = this.service.nativeReplies;
      if (cards?.enabled()) {
        let r;
        try {
          r = await cards.post({ sessionId: d.sessionId, nonce: d.nonce, kind, createdAt: d.createdAt }, sessionLabel, route);
        } catch {
          r = "uncertain";
        }
        if (r !== "fallback") continue;
        if (!this.#gate(gen, route, st)) continue;
      }
      try {
        await this.channel.postReminder({
          sessionId: d.sessionId,
          sessionLabel,
          kind,
          waitedMinutes: (ok.now - d.createdAt) / 60_000,
          dashboardUrl: this.config.dashboardUrl || "",
          route,
        });
      } catch {
        this.log("posting reminder failed; not retried");
      }
    }
  }

  #evict(st) {
    const sentKeys = Object.keys(st.sent);
    if (sentKeys.length > NATIVE_MAX) {
      sentKeys.sort((a, b) => st.sent[a] - st.sent[b]);
      // Evicted markers may still be pending: the floor keeps them from firing again.
      for (const k of sentKeys.slice(0, sentKeys.length - NATIVE_MAX)) {
        st.floor = Math.max(st.floor, st.sent[k]);
        delete st.sent[k];
      }
    }
  }
}
