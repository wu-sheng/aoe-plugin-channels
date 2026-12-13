// Remote Dev Desktop file requests (v0.8). Read-only polling of the desktop
// files gateway's private GET /control/events over its Unix socket; nothing is
// ever written to the gateway. A missing socket or gateway is normal (null).
//
// Two independent outputs, each at most once, recorded in plugin storage
// BEFORE dispatch (an ambiguous failure is never retried):
//   - completion: a live owning session gets ONE fixed prompt carrying only
//     the validated transfer id. Needs no Slack at all.
//   - reminder: an active request gets ONE generic Slack DM with an opaque
//     https://<desktop>/desktop?transfer=<id> link, timed by the adaptive
//     presence policy like a blocking native request. Single-owner DM only.
// Events carry no names, paths or titles; the worker never asks for any.

import { request } from "node:http";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { blockingDueAt } from "./adaptive.mjs";

export const TRANSFER_POLL_MS = 10_000;
const KEY = "transfers.v1";
const MAX_IDS = 200; // per map; ~30 KB stored at most
const MAX_EVENTS = 1000;
const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 2000;
const REMIND_PER_TICK = 3;
const ID_RE = /^[0-9a-f]{32}$/;
const SESSION_RE = /^[A-Za-z0-9._:-]{1,256}$/;

export function transferSocketPath(env = process.env) {
  const xdg = typeof env.XDG_RUNTIME_DIR === "string" ? env.XDG_RUNTIME_DIR.trim() : "";
  const base = xdg || `/run/user/${process.getuid?.() ?? 0}`;
  return join(base, "remote-dev-desktop", "files.sock");
}

/** Strictly validated events, or null when the list is unusable. */
export function parseEvents(body) {
  const list = body?.events;
  if (!Array.isArray(list) || list.length > MAX_EVENTS) return null;
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    if (typeof e.id !== "string" || !ID_RE.test(e.id)) continue;
    if (typeof e.session_id !== "string" || !SESSION_RE.test(e.session_id)) continue;
    if (e.kind !== "upload" && e.kind !== "download") continue;
    if (e.status !== "active" && e.status !== "completed") continue;
    if (!Number.isSafeInteger(e.created_at) || e.created_at <= 0) continue;
    out.push({ id: e.id, sessionId: e.session_id, kind: e.kind, status: e.status, createdAt: e.created_at, sensitive: e.sensitive !== false });
  }
  return out;
}

/**
 * GET /control/events over the private socket. Only an owner-held socket is
 * used; short timeout, bounded body. Any failure is null (gateway absent).
 */
export function readTransferEvents(path, { timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES } = {}) {
  try {
    const st = lstatSync(path);
    if (!st.isSocket() || (process.getuid && st.uid !== process.getuid())) return Promise.resolve(null);
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (!done) (done = true), resolve(v);
    };
    const req = request({ socketPath: path, path: "/control/events", method: "GET", headers: { Accept: "application/json" }, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(null);
      }
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > maxBytes) {
          req.destroy();
          return finish(null);
        }
        chunks.push(c);
      });
      res.on("end", () => {
        try {
          finish(parseEvents(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
        } catch {
          finish(null);
        }
      });
      res.on("error", () => finish(null));
    });
    const timer = setTimeout(() => (req.destroy(), finish(null)), timeoutMs + 500);
    timer.unref?.();
    req.on("timeout", () => (req.destroy(), finish(null)));
    req.on("error", () => finish(null));
    req.on("close", () => clearTimeout(timer));
    req.end();
  });
}

/** The only text a session ever receives; the id is validated hex. */
export function completionMessage(id) {
  if (!ID_RE.test(id)) throw new Error("bad transfer id");
  return (
    `Remote Dev Desktop file request ${id} was completed by the user. ` +
    `Call the file_request_status tool for transfer ${id} to read the result.`
  );
}

export class Transfers {
  /** @param {{host, channel, service, readEvents: () => Promise<object[]|null>, now, timers, log}} o */
  constructor({ host, channel, service, readEvents, now = Date.now, timers = { setTimeout, clearTimeout }, log = () => {} }) {
    Object.assign(this, { host, channel, service, readEvents, now, timers, log });
    this.st = null; // { done, dfloor, team_id, channel_id, rfloor, reminded, seen }
    this.timer = null;
    this.running = null;
    this.active = false;
  }

  start() {
    if (this.active || typeof this.readEvents !== "function") return;
    this.active = true;
    this.#arm(0);
  }

  stop() {
    this.active = false;
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  #arm(ms) {
    if (!this.active) return;
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => this.#arm(TRANSFER_POLL_MS));
    }, ms);
    this.timer?.unref?.();
  }

  /** One poll (never two at once). */
  tick() {
    this.running ??= this.#tick()
      .catch(() => this.log("file request poll failed"))
      .finally(() => (this.running = null));
    return this.running;
  }

  async #events() {
    try {
      return (await this.readEvents()) ?? null;
    } catch {
      return null;
    }
  }

  async #save() {
    try {
      await this.host.storageSet(KEY, this.st);
      return true;
    } catch {
      return false;
    }
  }

  async #load(events) {
    if (this.st) return true;
    let v;
    try {
      v = await this.host.storageGet(KEY);
    } catch {
      return false; // unknown is not empty
    }
    const obj = (x) => (x && typeof x === "object" && !Array.isArray(x) ? x : {});
    if (v && typeof v === "object") {
      this.st = {
        done: obj(v.done), dfloor: Number(v.dfloor) || 0,
        team_id: String(v.team_id ?? ""), channel_id: String(v.channel_id ?? ""),
        rfloor: Number(v.rfloor) || 0, reminded: obj(v.reminded), seen: obj(v.seen),
      };
      return true;
    }
    // First run ever: completions that predate the plugin are a baseline, not news.
    const done = {};
    for (const e of events) if (e.status === "completed") done[e.id] = e.createdAt;
    this.st = { done, dfloor: 0, team_id: this.channel.teamId || "", channel_id: this.channel.channelId || "", rfloor: this.now(), reminded: {}, seen: {} };
    this.#bound(this.st, new Set(events.map((e) => e.id)));
    if (await this.#save()) return true;
    this.st = null;
    return false;
  }

  /** Forget ids the gateway no longer lists; cap each map (floors keep evicted ids quiet). */
  #bound(st, listed) {
    for (const m of [st.done, st.reminded, st.seen]) for (const id of Object.keys(m)) if (!listed.has(id)) delete m[id];
    for (const [m, f] of [[st.done, "dfloor"], [st.reminded, "rfloor"]]) {
      const ids = Object.keys(m).sort((a, b) => m[a] - m[b]);
      for (const id of ids.slice(0, Math.max(0, ids.length - MAX_IDS))) (st[f] = Math.max(st[f], m[id])), delete m[id];
    }
    const seen = Object.keys(st.seen);
    for (const id of seen.slice(0, Math.max(0, seen.length - MAX_IDS))) delete st.seen[id];
  }

  async #liveSessions() {
    try {
      return (await this.host.sessionsList()).filter((s) => this.service.isLive(s));
    } catch {
      return null;
    }
  }

  async #tick() {
    const events = await this.#events();
    if (!events || !this.active) return;
    if (!(await this.#load(events))) return;
    const st = this.st;
    const before = JSON.stringify(st);
    this.#bound(st, new Set(events.map((e) => e.id)));
    const sessions = await this.#liveSessions();
    if (!sessions) {
      if (JSON.stringify(st) !== before) await this.#save();
      return;
    }
    const live = new Set(sessions.map((s) => String(s.id)));
    // Completion prompts: Slack-independent.
    for (const e of events) {
      if (e.status !== "completed" || e.id in st.done || e.createdAt <= st.dfloor || !live.has(e.sessionId)) continue;
      st.done[e.id] = e.createdAt;
      this.#bound(st, new Set(events.map((x) => x.id)));
      if (!(await this.#save())) {
        delete st.done[e.id];
        this.log("storing file request state failed; prompts skipped");
        return;
      }
      if (!this.active) return;
      try {
        await this.host.sessionMessageSend(e.sessionId, completionMessage(e.id));
      } catch {
        this.log("file request completion prompt failed; not retried");
      }
    }
    await this.#remind(events, sessions, live, before);
  }

  /** Slack reminder allowed now: adaptive on, connected, verified, single-owner private DM. */
  #slackReady() {
    const c = this.channel;
    const a = this.service.adaptive;
    return (
      !!a && a.enabled() === true && !a.slackDown() && c.authVerified === true && c.connected === true &&
      typeof c.channelId === "string" && c.channelId.startsWith("D") && c.allowedUsers instanceof Set &&
      c.allowedUsers.size === 1 && typeof c.postTransferReminder === "function"
    );
  }

  async #remind(events, sessions, live, before) {
    const st = this.st;
    const flush = async () => JSON.stringify(st) !== before && (await this.#save());
    if (!this.#slackReady()) return void (await flush());
    const route = { team: this.channel.teamId, channel: this.channel.channelId };
    if (st.team_id !== route.team || st.channel_id !== route.channel) {
      // New destination: requests from before it are never reminded there.
      Object.assign(st, { team_id: route.team, channel_id: route.channel, rfloor: this.now(), reminded: {}, seen: {} });
    }
    const cand = events.filter((e) => e.status === "active" && live.has(e.sessionId) && !(e.id in st.reminded) && e.createdAt > st.rfloor);
    if (!cand.length) return void (await flush());
    const policy = await this.service.adaptive.policy().catch(() => null);
    if (!policy || !this.#slackReady()) return void (await flush());
    const cfg = this.service.config;
    const waitMs = cfg.dashboardWaitSeconds * 1000;
    const blockMs = cfg.blockingQuestionTimeoutSeconds * 1000;
    const ancientMs = Math.max(2 * blockMs, 3_600_000);
    const t = this.now();
    const due = [];
    for (const e of cand.sort((a, b) => a.createdAt - b.createdAt)) {
      if (t - e.createdAt > ancientMs) continue;
      if (!(e.id in st.seen) || (st.seen[e.id] === 0 && policy === "strong")) st.seen[e.id] = policy === "strong" ? 1 : 0;
      const at = blockingDueAt({ createdAt: e.createdAt, strongAtCreation: st.seen[e.id] === 1, policy, waitMs, blockMs });
      if (t >= at && due.length < REMIND_PER_TICK) due.push(e);
    }
    this.#bound(st, new Set(events.map((e) => e.id)));
    if (!(await flush()) && JSON.stringify(st) !== before) {
      this.log("storing file request state failed; reminders skipped");
      return;
    }
    for (const e of due) {
      // Fresh re-check: still active and listed, owner still live, same route.
      const now = await this.#events();
      if (!now?.some((x) => x.id === e.id && x.sessionId === e.sessionId && x.status === "active")) continue;
      const fresh = await this.#liveSessions();
      if (!fresh?.some((s) => String(s.id) === e.sessionId)) continue;
      if (!this.#slackReady() || this.channel.teamId !== route.team || this.channel.channelId !== route.channel || this.st !== st) return;
      st.reminded[e.id] = e.createdAt;
      delete st.seen[e.id];
      if (!(await this.#save())) {
        delete st.reminded[e.id];
        this.log("storing file request state failed; reminders skipped");
        return;
      }
      try {
        await this.channel.postTransferReminder({
          transferId: e.id,
          kind: e.kind,
          sensitive: e.sensitive,
          sessionLabel: e.sensitive ? null : this.service.labelFor(fresh, e.sessionId),
          dashboardUrl: cfg.dashboardUrl || "",
          route,
        });
      } catch {
        this.log("posting file request reminder failed; not retried");
      }
    }
  }
}
