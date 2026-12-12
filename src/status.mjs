// Slack connection status for the Remote Dev Desktop. The worker publishes a
// tiny JSON file, {connected, updatedAt, pid[, auto]}, that the desktop reads to show
// whether Slack notifications are available. It never contains tokens, IDs or
// any other Slack data. While connected with adaptive delivery enabled it
// adds auto: {webWindowMs, nativeWebAt, slackAt, slackWindowMs} (epoch ms or
// 0, window durations in ms) so the desktop can run the same countdown.
//
// connected:true is refreshed every REFRESH_MS while it holds, so the desktop
// can expire it by timestamp (and check the pid) if this worker dies. Every
// write is atomic (temp file + rename) and private (0600). A worker never
// overwrites a file that another live worker owns, except to claim it with a
// fresh connected:true, so an old worker shutting down cannot clobber a newer
// worker's status.

import { readFile, writeFile, rename, unlink, mkdir, chmod, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const REFRESH_MS = 10_000;
const MAX_BYTES = 1024;

/** Fixed location, sibling to the desktop's channels.json; deliberately not XDG. */
export function slackStatusPath() {
  return join(homedir(), ".local", "state", "remote-dev-desktop", "slack-status.json");
}

const MAX_PID = 4_194_304; // Linux pid_max ceiling

export function defaultIsAlive(pid) {
  // kill(0|negative, 0) signals a process group; never treat those as a pid.
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_PID) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export class SlackStatus {
  /**
   * @param {object} opts
   * @param {string} opts.path status file; publishing is off without one
   * @param {()=>number} [opts.now] epoch ms
   * @param {number} [opts.pid]
   * @param {{setTimeout:Function, clearTimeout:Function}} [opts.timers]
   * @param {number} [opts.refreshMs]
   * @param {(pid:number)=>boolean} [opts.isAlive]
   * @param {(msg:string)=>void} [opts.log]
   */
  constructor({
    path,
    now = Date.now,
    pid = process.pid,
    timers = { setTimeout, clearTimeout },
    refreshMs = REFRESH_MS,
    isAlive = defaultIsAlive,
    log = () => {},
    auto = () => null,
  }) {
    this.path = path;
    this.now = now;
    this.pid = pid;
    this.timers = timers;
    this.refreshMs = refreshMs;
    this.isAlive = isAlive;
    this.log = log;
    this.auto = auto; // snapshot provider, read at each connected write
    this.want = false; // desired state
    this.published = null; // last state this worker wrote (null: never)
    this.timer = null;
    this.chain = Promise.resolve();
    this.closed = false;
  }

  /** Record the current connection state; writes only on change (and refresh while true). */
  set(connected) {
    if (this.closed) return this.chain;
    const want = connected === true;
    if (want === this.want && this.published !== null) return this.chain;
    this.want = want;
    this.#disarm();
    return this.#enqueue(false);
  }

  /** Final offline write on stop; no further writes or timers afterwards. */
  close() {
    if (this.closed) return this.chain;
    this.want = false;
    this.#disarm();
    const done = this.#enqueue(false);
    this.closed = true;
    return done;
  }

  #disarm() {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  #arm() {
    if (this.closed || !this.want || this.timer !== null) return;
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.#enqueue(true);
    }, this.refreshMs);
    this.timer?.unref?.();
  }

  #enqueue(refresh) {
    const run = this.chain.then(() => this.#flush(refresh));
    this.chain = run.catch(() => {});
    return this.chain;
  }

  async #flush(refresh) {
    const want = this.want;
    const existing = await this.#read();
    const foreign = existing && existing.pid !== this.pid && this.isAlive(existing.pid);
    if (want) {
      // A refresh never takes the file back from another live worker.
      if (refresh && foreign) {
        this.published = null;
        return;
      }
      if (await this.#write(true)) this.#arm();
      return;
    }
    // Offline: nothing to retract on a fresh start without a file, and a live
    // worker's file is its own. A dead worker's connected:true is cleared.
    if (!existing || foreign) {
      this.published = false;
      return;
    }
    if (existing.connected === false && this.published !== true) {
      this.published = false;
      return;
    }
    await this.#write(false);
  }

  async #read() {
    try {
      const raw = await readFile(this.path, "utf8");
      if (raw.length > MAX_BYTES) return { connected: true, pid: 0 };
      const obj = JSON.parse(raw);
      const pid = Number.isInteger(obj?.pid) && obj.pid > 0 ? obj.pid : 0;
      return { connected: obj?.connected === true, pid };
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      return { connected: true, pid: 0 }; // unreadable/malformed: owned by nobody alive
    }
  }

  async #write(connected) {
    const doc = { connected, updatedAt: this.now(), pid: this.pid };
    if (connected) {
      const auto = this.#autoFields();
      if (auto) doc.auto = auto;
    }
    const body = JSON.stringify(doc);
    // Unpredictable name, created exclusively: never follows or reuses an existing path.
    const tmp = `${this.path}.${this.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      await this.#ensureDir();
      await writeFile(tmp, body, { mode: 0o600, flag: "wx" });
      await chmod(tmp, 0o600);
      await rename(tmp, this.path);
      this.published = connected;
      return true;
    } catch {
      this.log("writing Slack status failed");
      await unlink(tmp).catch(() => {});
      this.published = null;
      if (connected) {
        // Fail offline: never leave an older connected:true from this worker standing.
        try {
          const cur = await this.#read();
          if (cur && cur.pid === this.pid && cur.connected) await unlink(this.path);
        } catch {
          /* best effort; the desktop expires it by timestamp */
        }
        this.#arm(); // retry while still connected
      }
      return false;
    }
  }

  /** {webWindowMs, nativeWebAt, slackAt, slackWindowMs}, all non-negative integers, or null. */
  #autoFields() {
    let a;
    try {
      a = this.auto();
    } catch {
      return null;
    }
    if (!a || typeof a !== "object") return null;
    const int = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
    const out = {
      webWindowMs: int(a.webWindowMs),
      nativeWebAt: int(a.nativeWebAt),
      slackAt: int(a.slackAt),
      slackWindowMs: int(a.slackWindowMs),
    };
    return Object.values(out).some((v) => v === null) ? null : out;
  }

  async #ensureDir() {
    const dir = dirname(this.path);
    try {
      await stat(dir);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
    }
  }
}
