// Offline tests: node --test connector.test.mjs
import { test as nodeTest, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { statSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { once } from 'node:events';
import {
  createConnector as realCreateConnector, PREFIX, SCRIPT_PATH, DISCONNECTED_TEXT, FAILED_TEXT, BUSY_TEXT,
} from '../connector.mjs';

// Every connector lives under BASE. Everything a test opens is registered here and torn down
// after each test, pass or fail, so a failing test cannot leave a handle that keeps the runner alive.
const BASE = mkdtempSync('/tmp/aoech-test-');
const opened = { connectors: new Set(), children: new Set(), sockets: new Set() };
afterEach(async () => {
  for (const s of opened.sockets) s.destroy();
  for (const ch of opened.children) if (ch.exitCode === null && ch.signalCode === null) ch.kill('SIGKILL');
  await Promise.all([...opened.children].map((ch) => ch.exited));
  await Promise.all([...opened.connectors].map((c) => c.close()));
  for (const set of Object.values(opened)) set.clear();
});
after(() => rmSync(BASE, { recursive: true, force: true }));
const createConnector = (opts) => {
  const c = realCreateConnector({ baseDir: BASE, ...opts });
  opened.connectors.add(c);
  return c;
};
const track = (child) => {
  child.exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  opened.children.add(child);
  return child;
};
const test = (name, fn) => nodeTest(name, { timeout: 20_000 }, fn);
const KEY = `${PREFIX}__slack`;
const launch = (session_id, extra = {}) => ({
  session_id, agent: 'codex', sandboxed: false, profile: null, cwd: '/tmp',
  servers: [{ name: 'fs', type: 'stdio', command: 'x', args: [], env: { K: 'V' } }], ...extra,
});

function recorder(impl) {
  const calls = [];
  const dispatch = async (method, params) => {
    calls.push({ method, params: structuredClone(params) });
    if (impl) return impl(method, params);
    if (method === 'mcp.tools.list') return { tools: [{ name: 'post', inputSchema: { type: 'object' } }] };
    return { content: [{ type: 'text', text: `ok ${params.session_id}` }] };
  };
  return { calls, dispatch };
}

// Spawns the stdio server exactly as the agent would, from the edit.
function spawnAgentServer(edit) {
  const [entry] = edit.add;
  const child = track(spawn(entry.command, entry.args, { env: entry.env, stdio: ['pipe', 'pipe', 'inherit'] }));
  child.stdin.on('error', () => {});
  const waiters = new Map(); // id -> { resolve, reject }
  const unsolicited = [];
  let buf = '';
  let n = 0;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      assert.equal(msg.jsonrpc, '2.0');
      const w = waiters.get(msg.id);
      if (w) { waiters.delete(msg.id); w.resolve(msg); } else unsolicited.push(msg);
    }
  });
  // A request whose server process dies fails at once instead of waiting for the test timeout.
  child.once('exit', (code, signal) => {
    for (const w of waiters.values()) w.reject(new Error(`stdio server exited (${code ?? signal})`));
    waiters.clear();
  });
  const request = (method, params) => {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.reject(new Error('stdio server exited'));
    const id = ++n;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((resolve, reject) => waiters.set(id, { resolve, reject }));
  };
  const raw = (line) => child.stdin.write(line + '\n');
  const stop = () => {
    child.stdin.end();
    return child.exited;
  };
  return { child, request, raw, stop, unsolicited };
}

// A raw same-user peer speaking the internal socket protocol.
async function rawPeer(path) {
  const sock = connect(path);
  opened.sockets.add(sock);
  sock.on('error', () => {});
  await once(sock, 'connect');
  const lines = [];
  const waiters = []; // { resolve, reject }
  let closed = false;
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const w = waiters.shift();
      if (w) w.resolve(msg); else lines.push(msg);
    }
  });
  sock.once('close', () => {
    closed = true;
    for (const w of waiters.splice(0)) w.reject(new Error('peer socket closed'));
  });
  const next = () => {
    if (lines.length) return Promise.resolve(lines.shift());
    if (closed) return Promise.reject(new Error('peer socket closed'));
    return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  };
  const send = (obj) => sock.write((typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n');
  return { sock, next, send };
}

const socketOf = (edit) => edit.add[0].args[1];

test('validates options', () => {
  assert.throws(() => createConnector({ server: 'slack' }), TypeError);
  assert.throws(() => createConnector({ dispatch() {}, server: 'bad name' }), TypeError);
  assert.throws(() => createConnector({ dispatch() {}, server: 'slack', callTimeoutMs: 0 }), TypeError);
});

test('rewrite skips native, sandboxed, unidentified and colliding launches', async () => {
  const c = createConnector({ ...recorder(), server: 'slack' });
  const cases = [
    launch('s', { agent: 'claude' }),
    launch('s', { agent: 'claude-code' }),
    launch('s', { agent: undefined }),
    launch('s', { sandboxed: true, sandbox: { container_workdir: '/w', mounts: [] } }),
    launch('s', { sandboxed: undefined }),
    launch(undefined),
    launch(''),
    launch(42),
    launch('s', { servers: undefined }),
    launch('s', { servers: [{ name: KEY, type: 'http', url: 'http://user' }] }),
    null,
  ];
  for (const params of cases) assert.deepEqual(await c.rewrite(params), {});
  await c.close();
});

test('rewrite adds one absolute stdio entry, private socket, nothing secret, other servers untouched', async () => {
  const c = createConnector({ ...recorder(), server: 'slack' });
  const params = launch('sess-secretless');
  const before = structuredClone(params);
  const edit = await c.rewrite(params);
  assert.deepEqual(params, before, 'input not mutated');
  assert.deepEqual(Object.keys(edit), ['add'], 'no drop');
  assert.equal(edit.add.length, 1);
  const [e] = edit.add;
  assert.deepEqual(Object.keys(e).sort(), ['args', 'command', 'env', 'name', 'type']);
  assert.equal(e.name, KEY);
  assert.equal(e.type, 'stdio');
  assert.equal(e.command, process.execPath);
  assert.ok(isAbsolute(e.command));
  assert.deepEqual(e.env, {});
  assert.equal(e.args.length, 2);
  assert.equal(e.args[0], SCRIPT_PATH);
  assert.ok(isAbsolute(e.args[0]) && isAbsolute(e.args[1]));
  assert.ok(!JSON.stringify(edit).includes('sess-secretless'), 'session id not in the entry');
  const sock = statSync(e.args[1]);
  assert.ok(sock.isSocket());
  assert.equal(sock.mode & 0o777, 0o600);
  const dir = statSync(dirname(e.args[1]));
  assert.equal(dir.mode & 0o777, 0o700);
  assert.equal(dir.uid, process.getuid());
  await c.close();
  assert.ok(!existsSync(e.args[1]));
  assert.ok(!existsSync(dirname(e.args[1])), 'private dir removed on close');
  assert.deepEqual(await c.rewrite(launch('later')), {}, 'closed connector adds nothing');
});

test('end to end: spawned stdio server speaks MCP and dispatch gets the bound session only', async () => {
  const r = recorder();
  const c = createConnector({ ...r, server: 'slack' });
  const agent = spawnAgentServer(await c.rewrite(launch('s1')));
  const init = await agent.request('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' },
  });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.capabilities, { tools: {} });
  agent.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.deepEqual((await agent.request('ping')).result, {});
  const list = await agent.request('tools/list', { cursor: 'c1', session_id: 'evil' });
  assert.equal(list.result.tools[0].name, 'post');
  const call = await agent.request('tools/call', {
    name: 'post', arguments: { text: 'hi', session_id: 'evil' }, session_id: 'evil',
  });
  assert.deepEqual(call.result, { content: [{ type: 'text', text: 'ok s1' }] });
  assert.deepEqual(r.calls, [
    { method: 'mcp.tools.list', params: { session_id: 's1', server: 'slack', cursor: 'c1' } },
    { method: 'mcp.tools.call', params: { session_id: 's1', server: 'slack', name: 'post', arguments: { text: 'hi', session_id: 'evil' } } },
  ]);
  assert.equal((await agent.request('resources/list')).error.code, -32601);
  assert.equal((await agent.request('tools/call', { arguments: {} })).error.code, -32602);
  agent.raw('{not json');
  const unknownInit = await agent.request('initialize', { protocolVersion: '1999-01-01' });
  assert.equal(unknownInit.result.protocolVersion, '2025-11-25');
  assert.equal(agent.unsolicited[0].error.code, -32700);
  assert.equal(r.calls.length, 2);
  assert.equal(await agent.stop(), 0, 'exits cleanly when stdin closes');
  await c.close();
});

test('isolation: each launch is bound to its own session, peers cannot choose one', async () => {
  const r = recorder();
  const c = createConnector({ ...r, server: 'slack' });
  const e1 = await c.rewrite(launch('s1'));
  const e2 = await c.rewrite(launch('s2'));
  assert.notEqual(socketOf(e1), socketOf(e2));
  assert.equal(dirname(socketOf(e1)), dirname(socketOf(e2)));
  const a1 = spawnAgentServer(e1);
  const a2 = spawnAgentServer(e2);
  const [x, y] = await Promise.all([
    a1.request('tools/call', { name: 'post', arguments: {} }),
    a2.request('tools/call', { name: 'post', arguments: { session_id: 's1' } }),
  ]);
  assert.equal(x.result.content[0].text, 'ok s1');
  assert.equal(y.result.content[0].text, 'ok s2');
  const peer = await rawPeer(socketOf(e2));
  peer.send({ id: 1, method: 'tools/call', session_id: 's1', params: { name: 'post', session_id: 's1', arguments: {} } });
  assert.equal((await peer.next()).result.content[0].text, 'ok s2');
  peer.send({ id: 2, method: 'mcp.tools.call', params: { name: 'post' } });
  assert.equal((await peer.next()).error.code, -32601, 'host method names are not exposed');
  assert.deepEqual(r.calls.map((k) => k.params.session_id).sort(), ['s1', 's2', 's2']);
  peer.sock.destroy();
  await Promise.all([a1.stop(), a2.stop()]);
  await c.close();
});

test('a relaunch supersedes the previous socket; revoke and close disconnect with relaunch advice', async () => {
  const c = createConnector({ ...recorder(), server: 'slack' });
  const first = await c.rewrite(launch('s1'));
  const old = spawnAgentServer(first);
  assert.equal((await old.request('tools/call', { name: 'post' })).result.content[0].text, 'ok s1');
  const second = await c.rewrite(launch('s1'));
  assert.notEqual(socketOf(first), socketOf(second));
  assert.ok(!existsSync(socketOf(first)), 'old socket removed');
  assert.equal((await old.request('tools/call', { name: 'post' })).result.content[0].text, 'ok s1',
    'already connected process keeps working until it exits');
  const late = spawnAgentServer(first);
  assert.deepEqual((await late.request('tools/call', { name: 'post' })).result,
    { content: [{ type: 'text', text: DISCONNECTED_TEXT }], isError: true });
  assert.equal((await late.request('tools/list')).error.message, DISCONNECTED_TEXT);
  const cur = spawnAgentServer(second);
  assert.equal((await cur.request('tools/list')).result.tools.length, 1);

  assert.equal(c.revoke('s1'), true);
  assert.ok(!existsSync(socketOf(second)));
  for (const a of [old, cur]) {
    const res = await a.request('tools/call', { name: 'post' });
    assert.equal(res.result.isError, true);
    assert.equal(res.result.content[0].text, DISCONNECTED_TEXT);
  }
  assert.equal(c.revoke('s1'), false);

  const other = spawnAgentServer(await c.rewrite(launch('s2')));
  assert.equal((await other.request('ping')).result && true, true);
  await other.request('tools/list');
  await c.close();
  assert.equal((await other.request('tools/list')).error.message, DISCONNECTED_TEXT);
  for (const a of [old, late, cur, other]) assert.equal(await a.stop(), 0);
});

test('failures, timeouts and bad results surface fixed text only', async () => {
  let mode = 'throw';
  const c = createConnector({
    server: 'slack',
    callTimeoutMs: 100,
    dispatch: async (method) => {
      if (mode === 'throw') throw new Error('xoxb-SECRET token leaked');
      if (mode === 'hang') return new Promise(() => {});
      if (mode === 'shape') return method === 'mcp.tools.list' ? { nope: 1 } : 'text';
      if (mode === 'huge') return { content: [{ type: 'text', text: 'x'.repeat(4 * 1024 * 1024) }] };
    },
  });
  const a = spawnAgentServer(await c.rewrite(launch('s1')));
  for (mode of ['throw', 'hang', 'shape', 'huge']) {
    const call = await a.request('tools/call', { name: 'post', arguments: {} });
    assert.equal(call.result.isError, true, mode);
    assert.equal(call.result.content.length, 1, mode);
    assert.equal(call.result.content[0].text, FAILED_TEXT, mode);
    if (mode !== 'huge') {
      const list = await a.request('tools/list');
      assert.deepEqual(list.error, { code: -32603, message: FAILED_TEXT }, mode);
    }
  }
  await a.stop();
  await c.close();
});

test('the 4 MiB limit counts the bytes of the result itself, not the frame', async () => {
  const LIMIT = 4 * 1024 * 1024;
  const overhead = Buffer.byteLength(JSON.stringify({ content: [{ type: 'text', text: '' }] }));
  let size = 0;
  const c = createConnector({
    server: 'slack',
    dispatch: async () => ({ content: [{ type: 'text', text: 'x'.repeat(size) }] }),
  });
  const a = spawnAgentServer(await c.rewrite(launch('s1')));
  size = LIMIT - overhead; // result is exactly 4 MiB: delivered
  const atLimit = await a.request('tools/call', { name: 'post' });
  assert.equal(atLimit.result.isError, undefined);
  assert.equal(atLimit.result.content[0].text.length, size);
  size = LIMIT - overhead + 1; // one byte over, though the frame wrapper adds well under 64 bytes
  const over = await a.request('tools/call', { name: 'post' });
  assert.equal(over.result.isError, true);
  assert.equal(over.result.content[0].text, FAILED_TEXT);
  assert.equal(await a.stop(), 0);
});

test('work is bounded: in-flight caps, connection cap, oversized frames', async () => {
  const gates = [];
  const c = createConnector({
    server: 'slack',
    maxInflightPerConnection: 2,
    maxConnectionsPerBinding: 2,
    maxRequestBytes: 4096,
    dispatch: () => new Promise((resolve) => gates.push(() => resolve({ content: [] }))),
  });
  const edit = await c.rewrite(launch('s1'));
  const a = spawnAgentServer(edit);
  const p1 = a.request('tools/call', { name: 'post' });
  const p2 = a.request('tools/call', { name: 'post' });
  const busy = await a.request('tools/call', { name: 'post' });
  assert.equal(busy.result.content[0].text, BUSY_TEXT);
  assert.equal((await a.request('tools/list')).error.message, BUSY_TEXT);
  gates.splice(0).forEach((g) => g());
  assert.deepEqual((await p1).result, { content: [] });
  assert.deepEqual((await p2).result, { content: [] });

  const big = await a.request('tools/call', { name: 'post', arguments: { t: 'x'.repeat(8192) } });
  assert.equal(big.result.content[0].text, DISCONNECTED_TEXT, 'oversized frame drops the connection');

  const peer = await rawPeer(socketOf(edit));
  const second = await rawPeer(socketOf(edit));
  // a's link was dropped above, so peer + second are the 2 allowed; a third is refused.
  const third = connect(socketOf(edit));
  opened.sockets.add(third);
  third.on('error', () => {});
  await once(third, 'close');
  second.sock.destroy();
  peer.send('{"id":1.5,"method":"tools/list"}');
  await once(peer.sock, 'close');
  await a.stop();
  await c.close();
});

test('stdio server reports disconnection when its socket never existed', async () => {
  const a = spawnAgentServer({ add: [{ command: process.execPath, args: [SCRIPT_PATH, '/nonexistent/aoech/x.sock'], env: {} }] });
  assert.equal((await a.request('initialize', {})).result.serverInfo.name, 'aoe-channels');
  assert.equal((await a.request('tools/call', { name: 'post' })).result.content[0].text, DISCONNECTED_TEXT);
  assert.equal(await a.stop(), 0);
});

test('stdio server refuses a relative socket path', async () => {
  const child = track(spawn(process.execPath, [SCRIPT_PATH, 'rel.sock'], { stdio: ['pipe', 'pipe', 'pipe'] }));
  assert.equal(await child.exited, 2);
});

test('revoke during a pending bind leaves nothing listening', async () => {
  const c = createConnector({ ...recorder(), server: 'slack' });
  const pending = c.rewrite(launch('s9'));
  c.revoke('s9');
  assert.deepEqual(await pending, {});
  const edit = await c.rewrite(launch('s9'));
  assert.equal(edit.add[0].name, KEY, 'a later launch binds again');
  await c.close();
});
