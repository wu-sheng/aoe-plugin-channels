// DM reply fallback for AoE host agent sessions that have no Channels `reply` tool (for example,
// sessions launched before the plugin was installed). issue() returns a short shell command the
// agent can run to send one plain-text reply to the thread that asked. The command carries only a
// private socket path and a fresh single-use key; the key maps to one session and question held
// in memory here, so the client never chooses a target. Nothing is logged or written to disk
// except the socket itself, inside a private mkdtemp directory removed by close().

import { createServer } from 'node:net';
import { mkdtemp, chmod, lstat } from 'node:fs/promises';
import { rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const CLIENT_PATH = fileURLToPath(new URL('../bin/dm-reply.mjs', import.meta.url));
export const KEY_ENV = 'AOE_DM_KEY';
export const KEY_RE = /^[0-9a-f]{64}$/;
export const MAX_MESSAGE_CHARS = 3500; // Slack plain text, well under its 4000-character limit
export const MAX_REQUEST_BYTES = 14 * 1024; // any valid {key,message} line fits
export const HEREDOC_END = 'AOE_DM_REPLY';
export const PLACEHOLDER = '<reply text>';

const MAX_SOCKET_PATH = 100; // sun_path is 104 bytes on macOS, 108 on Linux
const MAX_ID = 256;
const DEFAULTS = {
  ttlMs: 60 * 60 * 1000,
  maxKeys: 256,
  requestTimeoutMs: 5_000,
  sendTimeoutMs: 20_000,
  maxConnections: 16,
  maxRequestBytes: MAX_REQUEST_BYTES,
};
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const SEND_TIMEOUT = Symbol('timeout');

export function shellQuote(s) {
  return `'${String(s).replaceAll("'", `'\\''`)}'`;
}

/** Returns {ok:true,message} or {ok:false,error:'empty'|'too_long'|'invalid'}. */
export function normalizeMessage(text) {
  if (typeof text !== 'string' || !text.isWellFormed()) return { ok: false, error: 'invalid' };
  const message = text.replace(/\r\n?/g, '\n').trim();
  if (CONTROL_RE.test(message)) return { ok: false, error: 'invalid' };
  if (!message) return { ok: false, error: 'empty' };
  let n = 0;
  for (const _ of message) if (++n > MAX_MESSAGE_CHARS) return { ok: false, error: 'too_long' };
  return { ok: true, message };
}

const digest = (key) => createHash('sha256').update(key).digest('hex');
const validId = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export class DMReturn {
  #send;
  #now;
  #limits;
  #baseDir;
  #execPath;
  #clientPath;
  #entries = new Map(); // sha256(key) -> { sessionId, questionId, expiresAt }; insertion order = age
  #listening = null; // Promise<listener> while binding or bound
  #listener = null;
  #socks = new Set();
  #closed = false;
  #onExit = () => this.#teardown(this.#listener);

  /**
   * @param {object} opts
   * @param {(r: {sessionId: string, questionId: string, message: string}) => Promise<boolean>} opts.send
   * @param {() => number} [opts.now]
   * Test options: baseDir, ttlMs, maxKeys, requestTimeoutMs, sendTimeoutMs, maxConnections,
   * maxRequestBytes, execPath, clientPath.
   */
  constructor({ send, now = Date.now, baseDir, execPath = process.execPath, clientPath = CLIENT_PATH, ...limits } = {}) {
    if (typeof send !== 'function') throw new TypeError('send must be a function');
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.#send = send;
    this.#now = now;
    this.#baseDir = baseDir;
    this.#execPath = execPath;
    this.#clientPath = clientPath;
    this.#limits = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS)) {
      if (Number.isSafeInteger(limits[k]) && limits[k] > 0) this.#limits[k] = limits[k];
    }
  }

  /** Number of live keys. */
  get size() {
    this.#prune();
    return this.#entries.size;
  }

  /** Returns {hint, cancel} for one reply to (sessionId, questionId), or null if unavailable. */
  async issue(sessionId, questionId) {
    if (this.#closed || process.platform === 'win32') return null;
    if (!validId(sessionId) || !validId(questionId)) return null;
    let l;
    try {
      l = await this.#ensureListener();
    } catch {
      return null;
    }
    if (this.#closed || !l) return null;
    this.#prune();
    while (this.#entries.size >= this.#limits.maxKeys) {
      this.#entries.delete(this.#entries.keys().next().value);
    }
    const key = randomBytes(32).toString('hex');
    const id = digest(key);
    this.#entries.set(id, { sessionId, questionId, expiresAt: this.#now() + this.#limits.ttlMs });
    const hint =
      `${KEY_ENV}=${key} ${shellQuote(this.#execPath)} ${shellQuote(this.#clientPath)} ` +
      `${shellQuote(l.path)} <<'${HEREDOC_END}'\n${PLACEHOLDER}\n${HEREDOC_END}`;
    return { hint, cancel: () => void this.#entries.delete(id) };
  }

  /** Invalidates every key issued for the session. Returns how many were removed. */
  revoke(sessionId) {
    let n = 0;
    for (const [id, e] of this.#entries) {
      if (e.sessionId === sessionId) {
        this.#entries.delete(id);
        n++;
      }
    }
    return n;
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#entries.clear();
    for (const s of this.#socks) s.destroy();
    this.#socks.clear();
    const pending = this.#listening;
    if (pending) await pending.catch(() => null);
    this.#teardown(this.#listener);
  }

  #prune() {
    const t = this.#now();
    for (const [id, e] of this.#entries) if (e.expiresAt <= t) this.#entries.delete(id);
  }

  #ensureListener() {
    this.#listening ??= this.#bind().catch((e) => {
      this.#listening = null;
      throw e;
    });
    return this.#listening;
  }

  async #bind() {
    const dir = await mkdtemp(join(this.#baseDir ?? tmpdir(), 'aoedm-'));
    const l = { dir, path: join(dir, 'r.sock'), srv: null, done: false };
    try {
      await chmod(dir, 0o700);
      const st = await lstat(dir);
      if (!st.isDirectory() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) {
        throw new Error('socket directory is not private');
      }
      if (Buffer.byteLength(l.path) > MAX_SOCKET_PATH) throw new Error('socket path too long');
      const srv = createServer({ allowHalfOpen: true }, (sock) => this.#handle(sock));
      l.srv = srv;
      srv.maxConnections = this.#limits.maxConnections;
      await new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen({ path: l.path, exclusive: true }, () => {
          srv.off('error', reject);
          resolve();
        });
      });
      srv.on('error', () => {});
      srv.unref();
      await chmod(l.path, 0o600);
      if (this.#closed) throw new Error('closed');
    } catch (e) {
      this.#teardown(l);
      throw e;
    }
    this.#listener = l;
    process.on('exit', this.#onExit);
    return l;
  }

  #teardown(l) {
    if (!l || l.done) return;
    l.done = true;
    if (l.srv) {
      try { l.srv.close(); } catch {}
    }
    try { unlinkSync(l.path); } catch {}
    try { rmdirSync(l.dir); } catch {}
    if (this.#listener === l) process.off('exit', this.#onExit);
  }

  #handle(sock) {
    if (this.#closed) return sock.destroy();
    this.#socks.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => this.#socks.delete(sock));
    const chunks = [];
    let size = 0;
    let done = false;
    const readTimer = setTimeout(() => sock.destroy(), this.#limits.requestTimeoutMs);
    readTimer.unref();
    const finish = () => {
      done = true;
      clearTimeout(readTimer);
      sock.pause(); // one request per socket: nothing after the first line is read
      this.#process(Buffer.concat(chunks)).then(
        (status) => {
          if (!sock.destroyed) sock.end(`{"status":"${status}"}\n`);
        },
        () => sock.destroy(),
      );
    };
    sock.on('data', (chunk) => {
      if (done) return;
      const nl = chunk.indexOf(10);
      const part = nl === -1 ? chunk : chunk.subarray(0, nl);
      size += part.length;
      if (size > this.#limits.maxRequestBytes) {
        done = true;
        clearTimeout(readTimer);
        return sock.destroy();
      }
      chunks.push(part);
      if (nl !== -1) finish();
    });
    sock.on('end', () => {
      if (!done) finish();
    });
  }

  /** Returns 'ok', 'rejected' (unknown, used or expired key), 'bad' (malformed) or 'failed'. */
  async #process(buf) {
    let req;
    try {
      req = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf));
    } catch {
      return 'bad';
    }
    if (!isPlainObject(req)) return 'bad';
    const fields = Object.keys(req);
    if (fields.length !== 2 || !fields.includes('key') || !fields.includes('message')) return 'bad';
    if (typeof req.key !== 'string' || !KEY_RE.test(req.key)) return 'rejected';
    const norm = normalizeMessage(req.message);
    if (!norm.ok) return 'bad';
    if (this.#closed) return 'rejected';
    const id = digest(req.key);
    const entry = this.#entries.get(id);
    this.#entries.delete(id); // consumed before sending, whatever the outcome
    if (!entry || entry.expiresAt <= this.#now()) return 'rejected';
    const { sessionId, questionId } = entry;
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, this.#limits.sendTimeoutMs, SEND_TIMEOUT);
      timer.unref();
    });
    try {
      const work = Promise.resolve().then(() => this.#send({ sessionId, questionId, message: norm.message }));
      work.catch(() => {});
      return (await Promise.race([work, timeout])) === true ? 'ok' : 'failed';
    } catch {
      return 'failed';
    } finally {
      clearTimeout(timer);
    }
  }
}
