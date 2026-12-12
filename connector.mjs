// AoE Channels stdio MCP connector for agents without native `mcp.serve` (everything except
// claude / claude-code). Imported by the plugin worker: createConnector() answers the
// `mcp.rewrite` hook by adding one stdio server per host launch. Executed directly
// (`node connector.mjs <socket>`): a stdio MCP server that relays tools/list and tools/call to
// the worker over a per-launch Unix socket. Dependency-free, Node >= 22. See CONNECTOR.md.

import { createServer, connect } from 'node:net';
import { mkdtemp, chmod, lstat } from 'node:fs/promises';
import { realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PREFIX = 'ws_remotedev_aoe_channels';
export const NATIVE_AGENTS = new Set(['claude', 'claude-code']);
export const SCRIPT_PATH = fileURLToPath(import.meta.url);
export const VERSION = '0.3.1';
export const DISCONNECTED_TEXT =
  'AoE Channels is not connected to this session. The AoE daemon or the plugin worker ' +
  'restarted, or the session was relaunched, archived or trashed. Restart the session to reconnect.';
export const FAILED_TEXT = 'AoE Channels tool call failed.';
export const BUSY_TEXT = 'AoE Channels is busy; try again shortly.';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_RESULT_BYTES = 4 * 1024 * 1024; // same ceiling as the native mcp.serve path
const MAX_STDIN_LINE = 1024 * 1024;
const MAX_SOCKET_PATH = 100; // sun_path is 104 bytes on macOS, 108 on Linux
const CHILD_MAX_PENDING = 32;
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULTS = {
  callTimeoutMs: 600_000, // the host's ceiling for forwarded calls
  maxRequestBytes: 2 * 1024 * 1024,
  maxBindings: 256,
  maxConnectionsPerBinding: 4,
  maxInflightPerConnection: 16,
  maxInflight: 64,
};

/** Calls onLine for each newline-terminated line of at most `max` bytes; onOverflow otherwise. */
function readLines(stream, max, onLine, onOverflow) {
  let parts = [];
  let size = 0;
  let skipping = false;
  stream.on('data', (chunk) => {
    let start = 0;
    let i;
    while ((i = chunk.indexOf(10, start)) !== -1) {
      const piece = chunk.subarray(start, i);
      start = i + 1;
      if (skipping) {
        skipping = false;
      } else if (size + piece.length > max) {
        onOverflow();
      } else {
        const line = (parts.length ? Buffer.concat([...parts, piece]) : piece).toString('utf8').trim();
        if (line) onLine(line);
      }
      parts = [];
      size = 0;
    }
    if (skipping || start === chunk.length) return;
    const rest = chunk.subarray(start);
    if (size + rest.length > max) {
      parts = [];
      size = 0;
      skipping = true;
      onOverflow();
    } else {
      parts.push(rest);
      size += rest.length;
    }
  });
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const toolError = (text) => ({ content: [{ type: 'text', text }], isError: true });

/**
 * @param {object} opts
 * @param {(method: 'mcp.tools.list'|'mcp.tools.call', params: object) => Promise<object>} opts.dispatch
 *   Resolves to the JSON-RPC result (ListToolsResult / CallToolResult). params are
 *   { session_id, server, cursor? } or { session_id, server, name, arguments }.
 * @param {string} opts.server Unprefixed server name; the agent sees `${PREFIX}__${server}`.
 * @param {string} [opts.baseDir] Parent of the private socket directory (default os.tmpdir()).
 */
export function createConnector({ dispatch, server, baseDir, ...overrides } = {}) {
  if (typeof dispatch !== 'function') throw new TypeError('dispatch must be a function');
  const key = `${PREFIX}__${server}`;
  if (typeof server !== 'string' || !NAME_RE.test(server) || !NAME_RE.test(key)) {
    throw new TypeError('server must be a valid MCP server name');
  }
  const limits = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) {
    if (overrides[k] !== undefined) {
      if (!Number.isSafeInteger(overrides[k]) || overrides[k] < 1) throw new TypeError(`${k} must be a positive integer`);
      limits[k] = overrides[k];
    }
  }

  let closed = false;
  let dirPromise = null;
  let dir = null;
  let inflight = 0;
  const listeners = new Map(); // session_id -> { srv, path }, insertion order = age
  const conns = new Map(); // session_id -> Set<Socket>, across all launches of the session
  const binding = new Map(); // session_id -> binds in progress
  const aborted = new Set(); // session_ids revoked while a bind was in progress
  const binds = new Set(); // bind attempts in progress, awaited by close()

  const onExit = () => {
    for (const l of listeners.values()) unlinkQuiet(l.path);
    if (dir) try { rmdirSync(dir); } catch {}
  };

  function unlinkQuiet(path) {
    try { unlinkSync(path); } catch {}
  }

  function dropListener(l) {
    l.srv.close();
    unlinkQuiet(l.path);
  }

  function ensureDir() {
    dirPromise ??= (async () => {
      const d = await mkdtemp(join(baseDir ?? tmpdir(), 'aoech-'));
      await chmod(d, 0o700);
      const st = await lstat(d);
      if (!st.isDirectory() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) {
        throw new Error('socket directory is not private');
      }
      dir = d;
      process.on('exit', onExit);
      return d;
    })().catch((e) => {
      dirPromise = null;
      throw e;
    });
    return dirPromise;
  }

  function handleConnection(sessionId, sock) {
    let set = conns.get(sessionId);
    if (!set) conns.set(sessionId, (set = new Set()));
    set.add(sock);
    let mine = 0;
    sock.on('error', () => {});
    sock.on('close', () => {
      set.delete(sock);
      if (set.size === 0 && conns.get(sessionId) === set) conns.delete(sessionId);
    });
    // Writes {id, result} or {id, error}; false when the result is not serializable or over 4 MiB.
    const send = ({ id, result, error }) => {
      if (sock.destroyed || !sock.writable) return false;
      let body;
      try { body = JSON.stringify(result ?? error); } catch { return false; }
      if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_RESULT_BYTES) return false;
      sock.write(`{"id":${id},"${result ? 'result' : 'error'}":${body}}\n`);
      return true;
    };
    const fail = (id, method, text) =>
      method === 'tools/call'
        ? send({ id, result: toolError(text) })
        : send({ id, error: { code: -32603, message: text } });

    readLines(sock, limits.maxRequestBytes, (line) => {
      if (sock.destroyed) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return sock.destroy(); }
      if (!isPlainObject(msg) || !Number.isSafeInteger(msg.id)) return sock.destroy();
      const { id, method } = msg;
      const params = isPlainObject(msg.params) ? msg.params : {};
      let hostMethod;
      // session_id always comes from the binding; anything the peer sends is ignored.
      const hostParams = { session_id: sessionId, server };
      if (method === 'tools/list') {
        hostMethod = 'mcp.tools.list';
        if (typeof params.cursor === 'string') hostParams.cursor = params.cursor;
      } else if (method === 'tools/call') {
        hostMethod = 'mcp.tools.call';
        const args = params.arguments ?? {};
        if (typeof params.name !== 'string' || !params.name || !isPlainObject(args)) {
          return send({ id, error: { code: -32602, message: 'Invalid params' } });
        }
        hostParams.name = params.name;
        hostParams.arguments = args;
      } else {
        return send({ id, error: { code: -32601, message: 'Method not found' } });
      }
      if (closed) return fail(id, method, DISCONNECTED_TEXT);
      if (mine >= limits.maxInflightPerConnection || inflight >= limits.maxInflight) {
        return fail(id, method, BUSY_TEXT);
      }
      mine++;
      inflight++;
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, limits.callTimeoutMs, TIMEOUT);
        timer.unref?.();
      });
      const work = Promise.resolve().then(() => dispatch(hostMethod, hostParams));
      // Slots are held until dispatch settles, so a hung dispatch cannot cause unbounded work.
      work.then(release, release);
      Promise.race([work, timeout]).then(
        (result) => {
          clearTimeout(timer);
          const ok =
            result !== TIMEOUT &&
            isPlainObject(result) &&
            (method !== 'tools/list' || Array.isArray(result.tools)) &&
            send({ id, result });
          if (!ok) fail(id, method, FAILED_TEXT);
        },
        () => {
          clearTimeout(timer);
          fail(id, method, FAILED_TEXT);
        },
      );
    }, () => sock.destroy());

    function release() {
      mine--;
      inflight--;
    }
  }

  async function bind(sessionId) {
    const d = await ensureDir();
    const path = join(d, `${randomBytes(12).toString('hex')}.sock`);
    if (Buffer.byteLength(path) > MAX_SOCKET_PATH) throw new Error('socket path too long');
    const srv = createServer((sock) => handleConnection(sessionId, sock));
    srv.maxConnections = limits.maxConnectionsPerBinding;
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen({ path, exclusive: true }, () => {
        srv.off('error', reject);
        resolve();
      });
    });
    srv.on('error', () => {});
    const l = { srv, path };
    try {
      await chmod(path, 0o600);
    } catch (e) {
      dropListener(l);
      throw e;
    }
    return l;
  }

  async function rewrite(params) {
    const p = isPlainObject(params) ? params : {};
    if (closed || process.platform === 'win32') return {};
    if (typeof p.agent !== 'string' || NATIVE_AGENTS.has(p.agent.toLowerCase())) return {};
    if (p.sandboxed !== false || p.sandbox != null) return {};
    const sessionId = p.session_id;
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) return {};
    if (!Array.isArray(p.servers) || p.servers.some((s) => isPlainObject(s) && s.name === key)) return {};

    binding.set(sessionId, (binding.get(sessionId) ?? 0) + 1);
    const attempt = bind(sessionId).catch(() => null);
    binds.add(attempt);
    const l = await attempt;
    binds.delete(attempt);
    const n = binding.get(sessionId) - 1;
    if (n) binding.set(sessionId, n);
    else binding.delete(sessionId);
    const wasAborted = aborted.has(sessionId);
    if (!n) aborted.delete(sessionId);
    if (!l) return {};
    if (closed || wasAborted) {
      dropListener(l);
      return {};
    }
    // One listening socket per session: a new launch supersedes the previous one. Connections
    // already made by the previous launch's process keep working until that process exits.
    const prev = listeners.get(sessionId);
    if (prev) {
      listeners.delete(sessionId);
      dropListener(prev);
    }
    while (listeners.size >= limits.maxBindings) {
      const [oldId, old] = listeners.entries().next().value;
      listeners.delete(oldId);
      dropListener(old);
    }
    listeners.set(sessionId, l);
    return {
      add: [{ name: key, type: 'stdio', command: process.execPath, args: [SCRIPT_PATH, l.path], env: {} }],
    };
  }

  function revoke(sessionId) {
    if (binding.has(sessionId)) aborted.add(sessionId);
    const l = listeners.get(sessionId);
    if (l) {
      listeners.delete(sessionId);
      dropListener(l);
    }
    const set = conns.get(sessionId);
    if (set) {
      conns.delete(sessionId);
      for (const s of set) s.destroy();
    }
    return Boolean(l || set);
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const id of [...listeners.keys(), ...conns.keys()]) revoke(id);
    await Promise.all(binds);
    if (dirPromise) await dirPromise.catch(() => {});
    if (dir) try { rmdirSync(dir); } catch {}
    process.off('exit', onExit);
  }

  return { key, rewrite, revoke, close };
}

const TIMEOUT = Symbol('timeout');

// ---------------------------------------------------------------------------------------------
// stdio MCP side, run by the agent as `node connector.mjs <socket path>`.

export function runStdio(argv, { stdin = process.stdin, stdout = process.stdout } = {}) {
  const socketPath = argv[0];
  if (argv.length !== 1 || typeof socketPath !== 'string' || !isAbsolute(socketPath)) {
    process.stderr.write('usage: connector.mjs <absolute socket path>\n');
    process.exitCode = 2;
    return;
  }
  const out = (msg) => {
    if (!stdout.destroyed) stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  };
  stdout.on('error', () => process.exit(0));

  let open = true;
  let nextId = 1;
  const pending = new Map(); // ipc id -> { id, method, cancelled }
  const sock = connect(socketPath);
  sock.on('error', () => {});
  const disconnected = (id, method) =>
    method === 'tools/call'
      ? out({ id, result: toolError(DISCONNECTED_TEXT) })
      : out({ id, error: { code: -32603, message: DISCONNECTED_TEXT } });
  sock.on('close', () => {
    open = false;
    for (const p of pending.values()) if (!p.cancelled) disconnected(p.id, p.method);
    pending.clear();
  });
  readLines(sock, MAX_RESULT_BYTES + 64 * 1024, (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return sock.destroy(); }
    const p = isPlainObject(msg) ? pending.get(msg.id) : undefined;
    if (!p) return;
    pending.delete(msg.id);
    if (p.cancelled) return;
    if (isPlainObject(msg.error)) {
      const code = Number.isSafeInteger(msg.error.code) ? msg.error.code : -32603;
      const message = typeof msg.error.message === 'string' ? msg.error.message.slice(0, 500) : FAILED_TEXT;
      out({ id: p.id, error: { code, message } });
    } else if (isPlainObject(msg.result)) {
      out({ id: p.id, result: msg.result });
    } else {
      out({ id: p.id, error: { code: -32603, message: FAILED_TEXT } });
    }
  }, () => sock.destroy());

  function forward(id, method, params) {
    if (!open) return disconnected(id, method);
    let ipcParams;
    if (method === 'tools/list') {
      ipcParams = typeof params.cursor === 'string' ? { cursor: params.cursor } : {};
    } else {
      const args = params.arguments ?? {};
      if (typeof params.name !== 'string' || !params.name || !isPlainObject(args)) {
        return out({ id, error: { code: -32602, message: 'Invalid params' } });
      }
      ipcParams = { name: params.name, arguments: args };
    }
    if (pending.size >= CHILD_MAX_PENDING) {
      return method === 'tools/call'
        ? out({ id, result: toolError(BUSY_TEXT) })
        : out({ id, error: { code: -32603, message: BUSY_TEXT } });
    }
    const ipcId = nextId++;
    pending.set(ipcId, { id, method, cancelled: false });
    sock.write(JSON.stringify({ id: ipcId, method, params: ipcParams }) + '\n');
  }

  readLines(stdin, MAX_STDIN_LINE, (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch {
      return out({ id: null, error: { code: -32700, message: 'Parse error' } });
    }
    if (!isPlainObject(msg)) return out({ id: null, error: { code: -32600, message: 'Invalid Request' } });
    const { id, method } = msg;
    const params = isPlainObject(msg.params) ? msg.params : {};
    if (typeof method !== 'string') return; // a response to a request we never send
    if (typeof id !== 'string' && typeof id !== 'number') {
      if (method === 'notifications/cancelled') {
        for (const p of pending.values()) if (p.id === params.requestId) p.cancelled = true;
      }
      return; // notifications need no reply
    }
    switch (method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        return out({
          id,
          result: {
            protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'aoe-channels', version: VERSION },
          },
        });
      }
      case 'ping':
        return out({ id, result: {} });
      case 'tools/list':
      case 'tools/call':
        return forward(id, method, params);
      default:
        return out({ id, error: { code: -32601, message: 'Method not found' } });
    }
  }, () => out({ id: null, error: { code: -32600, message: 'Request too large' } }));

  stdin.on('end', () => sock.destroy());
  stdin.on('close', () => sock.destroy());
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(SCRIPT_PATH);
  } catch {
    return false;
  }
}

if (isMain()) runStdio(process.argv.slice(2));
