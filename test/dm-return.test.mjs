// DMReturn and bin/dm-reply.mjs: single-use keys over a private Unix socket, with a fake send,
// a fake clock and temp directories. No Slack, no AoE, no real config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { DMReturn, CLIENT_PATH, PLACEHOLDER, MAX_MESSAGE_CHARS, shellQuote } from '../src/dm-return.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const T0 = 1_700_000_000_000;
const OK = 'Reply sent to Slack.';
const REJECTED = 'Reply not sent: this reply command is invalid, expired or already used.';
const FAILED = 'Reply not confirmed by Slack. This reply command cannot be used again.';

function setup(t, opts = {}) {
  const base = mkdtempSync(join(tmpdir(), 'dmt-'));
  const sent = [];
  const clock = { t: T0 };
  let result = true;
  const dm = new DMReturn({
    send: opts.send ?? (async (r) => (sent.push(r), result)),
    now: () => clock.t,
    baseDir: base,
    ...opts,
  });
  t.after(async () => {
    await dm.close();
    rmSync(base, { recursive: true, force: true });
  });
  return { dm, sent, clock, base, setResult: (v) => (result = v) };
}

function parseHint(hint) {
  const key = /^AOE_DM_KEY=([0-9a-f]{64}) /.exec(hint)?.[1];
  const args = [...hint.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) => m[1].replaceAll(`'\\''`, "'"));
  return { key, node: args[0], client: args[1], path: args[2] };
}

/** Writes raw bytes, half-closes, and resolves with what the server sent before closing. */
function raw(path, data, { end = true } = {}) {
  return new Promise((resolve) => {
    let buf = '';
    const sock = connect({ path });
    sock.setEncoding('utf8');
    sock.on('connect', () => (end ? sock.end(data) : sock.write(data)));
    sock.on('data', (s) => (buf += s));
    sock.on('error', () => {});
    sock.on('close', () => resolve(buf));
  });
}
const status = async (path, obj) => {
  const out = await raw(path, typeof obj === 'string' ? obj : `${JSON.stringify(obj)}\n`);
  return out ? JSON.parse(out).status : null;
};

function sh(cmd, env = {}) {
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-c', cmd], { env: { PATH: process.env.PATH, ...env }, timeout: 20_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}
const runHint = (hint, message) => sh(hint.split(PLACEHOLDER).join(message));

test('hint is a quoted command with a fresh key and no identifiers', async (t) => {
  const { dm, base } = setup(t);
  const a = await dm.issue('session-secret-id', 'question-secret-id');
  const b = await dm.issue('session-secret-id', 'question-secret-id');
  assert.ok(a && b);
  for (const h of [a.hint, b.hint]) {
    assert.doesNotMatch(h, /session-secret-id|question-secret-id/);
    const p = parseHint(h);
    assert.match(p.key, /^[0-9a-f]{64}$/);
    assert.equal(p.node, process.execPath);
    assert.equal(p.client, CLIENT_PATH);
    assert.equal(p.client, join(ROOT, 'bin', 'dm-reply.mjs'));
    assert.ok(p.path.startsWith(join(base, 'aoedm-')));
    assert.ok(Buffer.byteLength(p.path) <= 100);
    assert.match(h, /<<'AOE_DM_REPLY'\n<reply text>\nAOE_DM_REPLY$/);
  }
  const pa = parseHint(a.hint);
  const pb = parseHint(b.hint);
  assert.notEqual(pa.key, pb.key);
  assert.equal(pa.path, pb.path, 'one socket per instance');
  assert.equal(statSync(dirname(pa.path)).mode & 0o777, 0o700);
  assert.equal(statSync(pa.path).mode & 0o777, 0o600);
  assert.equal(dm.size, 2);
});

test('concurrent issues share one lazy bind and all keys work', async (t) => {
  const { dm, sent } = setup(t);
  const issued = await Promise.all(Array.from({ length: 12 }, (_, i) => dm.issue(`s${i}`, `q${i}`)));
  const paths = new Set(issued.map((x) => parseHint(x.hint).path));
  assert.equal(paths.size, 1);
  const results = await Promise.all(issued.map((x, i) =>
    status(parseHint(x.hint).path, { key: parseHint(x.hint).key, message: `m${i}` })));
  assert.deepEqual(results, issued.map(() => 'ok'));
  assert.deepEqual(sent.map((r) => r.sessionId).sort(), issued.map((_, i) => `s${i}`).sort());
  for (const r of sent) assert.equal(r.questionId, `q${r.sessionId.slice(1)}`);
  for (const r of sent) assert.equal(r.message, `m${r.sessionId.slice(1)}`);
});

test('valid key sends once to its session; replay and forgery are rejected', async (t) => {
  const { dm, sent } = setup(t);
  const { hint } = await dm.issue('s1', 'q1');
  const { key, path } = parseHint(hint);
  assert.equal(await status(path, { key, message: '  hello\r\nworld  ' }), 'ok');
  assert.deepEqual(sent, [{ sessionId: 's1', questionId: 'q1', message: 'hello\nworld' }]);
  assert.equal(await status(path, { key, message: 'again' }), 'rejected', 'replay');
  assert.equal(await status(path, { key: randomBytes(32).toString('hex'), message: 'x' }), 'rejected', 'forged');
  assert.equal(await status(path, { key: key.toUpperCase(), message: 'x' }), 'rejected');
  assert.equal(await status(path, { key: 'k', message: 'x' }), 'rejected');
  assert.equal(sent.length, 1);
});

test('client cannot choose a target or send malformed requests', async (t) => {
  const { dm, sent } = setup(t);
  const { hint } = await dm.issue('s1', 'q1');
  const { key, path } = parseHint(hint);
  assert.equal(await status(path, { key, message: 'x', sessionId: 's2' }), 'bad');
  assert.equal(await status(path, { key, message: 'x', questionId: 'q2' }), 'bad');
  assert.equal(await status(path, { key, message: 7 }), 'bad');
  assert.equal(await status(path, { key, message: '   ' }), 'bad');
  assert.equal(await status(path, { key, message: 'a\u0000b' }), 'bad');
  assert.equal(await status(path, { key, message: '\ud800' }), 'bad');
  assert.equal(await status(path, { key, message: 'x'.repeat(MAX_MESSAGE_CHARS + 1) }), 'bad');
  assert.equal(await status(path, [key, 'x']), 'bad');
  assert.equal(await status(path, 'not json\n'), 'bad');
  assert.equal(await status(path, Buffer.from([0xff, 0xfe, 0x0a])), 'bad');
  assert.equal(sent.length, 0);
  // Malformed requests do not burn the key; the longest valid message still fits.
  const longest = '😀'.repeat(MAX_MESSAGE_CHARS);
  assert.equal(await status(path, { key, message: longest }), 'ok');
  assert.deepEqual(sent, [{ sessionId: 's1', questionId: 'q1', message: longest }]);
});

test('oversized request is dropped without sending or consuming', async (t) => {
  const { dm, sent } = setup(t);
  const { hint } = await dm.issue('s1', 'q1');
  const { key, path } = parseHint(hint);
  const out = await raw(path, `${JSON.stringify({ key, message: 'x' })}${' '.repeat(15 * 1024)}`);
  assert.equal(out, '');
  assert.equal(sent.length, 0);
  assert.equal(await status(path, { key, message: 'ok' }), 'ok');
});

test('only the first request on a socket is processed', async (t) => {
  const { dm, sent } = setup(t);
  const a = parseHint((await dm.issue('s1', 'q1')).hint);
  const b = parseHint((await dm.issue('s2', 'q2')).hint);
  const out = await raw(a.path, `${JSON.stringify({ key: a.key, message: 'one' })}\n${JSON.stringify({ key: b.key, message: 'two' })}\n`);
  assert.equal(out, '{"status":"ok"}\n');
  assert.deepEqual(sent.map((r) => r.message), ['one']);
  assert.equal(await status(b.path, { key: b.key, message: 'two' }), 'ok');
});

test('idle connection is closed after the request timeout', async (t) => {
  const { dm, sent } = setup(t, { requestTimeoutMs: 100 });
  const { path } = parseHint((await dm.issue('s1', 'q1')).hint);
  const started = Date.now();
  const out = await raw(path, '{"key":', { end: false });
  assert.equal(out, '');
  assert.ok(Date.now() - started < 5000);
  assert.equal(sent.length, 0);
});

test('keys expire after one hour', async (t) => {
  const { dm, sent, clock } = setup(t);
  const a = parseHint((await dm.issue('s1', 'q1')).hint);
  const b = parseHint((await dm.issue('s1', 'q2')).hint);
  clock.t += 60 * 60 * 1000 - 1;
  assert.equal(await status(a.path, { key: a.key, message: 'in time' }), 'ok');
  clock.t += 1;
  assert.equal(await status(b.path, { key: b.key, message: 'late' }), 'rejected');
  assert.equal(sent.length, 1);
  assert.equal(dm.size, 0);
});

test('cancel and revoke invalidate keys for that question or session only', async (t) => {
  const { dm, sent } = setup(t);
  const c = await dm.issue('s1', 'q1');
  const r1 = parseHint((await dm.issue('s1', 'q2')).hint);
  const r2 = parseHint((await dm.issue('s1', 'q3')).hint);
  const other = parseHint((await dm.issue('s2', 'q4')).hint);
  c.cancel();
  c.cancel();
  assert.equal(await status(r1.path, { key: parseHint(c.hint).key, message: 'x' }), 'rejected');
  assert.equal(dm.revoke('s1'), 2);
  assert.equal(dm.revoke('s1'), 0);
  assert.equal(await status(r1.path, { key: r1.key, message: 'x' }), 'rejected');
  assert.equal(await status(r2.path, { key: r2.key, message: 'x' }), 'rejected');
  assert.equal(await status(other.path, { key: other.key, message: 'kept' }), 'ok');
  assert.deepEqual(sent, [{ sessionId: 's2', questionId: 'q4', message: 'kept' }]);
});

test('key map is bounded and evicts the oldest', async (t) => {
  const { dm } = setup(t, { maxKeys: 3 });
  const hints = [];
  for (let i = 0; i < 4; i++) hints.push(parseHint((await dm.issue('s', `q${i}`)).hint));
  assert.equal(dm.size, 3);
  assert.equal(await status(hints[0].path, { key: hints[0].key, message: 'x' }), 'rejected');
  assert.equal(await status(hints[3].path, { key: hints[3].key, message: 'x' }), 'ok');
});

test('failed, throwing or hung send reports failure and still consumes the key', async (t) => {
  let mode = 'false';
  const calls = [];
  const { dm } = setup(t, {
    sendTimeoutMs: 100,
    send: async (r) => {
      calls.push(r);
      if (mode === 'throw') throw new Error('boom');
      if (mode === 'hang') return new Promise(() => {});
      if (mode === 'truthy') return 'yes';
      return false;
    },
  });
  for (mode of ['false', 'throw', 'hang', 'truthy']) {
    const { key, path } = parseHint((await dm.issue('s1', mode)).hint);
    assert.equal(await status(path, { key, message: 'x' }), 'failed', mode);
    assert.equal(await status(path, { key, message: 'x' }), 'rejected', mode);
  }
  assert.equal(calls.length, 4);
});

test('close removes the socket and directory and disables issue', async (t) => {
  const { dm, sent } = setup(t);
  const { key, path } = parseHint((await dm.issue('s1', 'q1')).hint);
  await dm.close();
  await dm.close();
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(dirname(path)), false);
  assert.equal(dm.size, 0);
  assert.equal(await dm.issue('s1', 'q2'), null);
  assert.equal(await raw(path, `${JSON.stringify({ key, message: 'x' })}\n`), '');
  assert.equal(sent.length, 0);
});

test('close during the first bind leaves nothing behind', async (t) => {
  const { dm, base } = setup(t);
  const p = dm.issue('s1', 'q1');
  await dm.close();
  assert.equal(await p, null);
  assert.deepEqual((await import('node:fs')).readdirSync(base), []);
});

test('issue rejects invalid ids and is lazy', async (t) => {
  const { dm, base } = setup(t);
  assert.equal(await dm.issue('', 'q'), null);
  assert.equal(await dm.issue('s', 'x'.repeat(257)), null);
  assert.equal(await dm.issue(1, 'q'), null);
  assert.deepEqual((await import('node:fs')).readdirSync(base), [], 'no socket before a valid issue');
  assert.throws(() => new DMReturn({}), TypeError);
});

test('bind failure returns null and a later issue retries', async (t) => {
  const missing = join(tmpdir(), `missing-${randomBytes(6).toString('hex')}`);
  t.after(() => rmSync(missing, { recursive: true, force: true }));
  const { dm: bad, sent } = setup(t, { baseDir: missing });
  assert.equal(await bad.issue('s1', 'q1'), null);
  (await import('node:fs')).mkdirSync(missing, { mode: 0o700 });
  const retried = await bad.issue('s1', 'q1');
  assert.ok(retried, 'a later issue binds again');
  const p = parseHint(retried.hint);
  assert.equal(await status(p.path, { key: p.key, message: 'after retry' }), 'ok');
  assert.equal(sent.length, 1);
  const long = mkdtempSync(join(tmpdir(), 'x'.repeat(90)));
  t.after(() => rmSync(long, { recursive: true, force: true }));
  const { dm: tooLong } = setup(t, { baseDir: long });
  assert.equal(await tooLong.issue('s1', 'q1'), null);
  assert.deepEqual((await import('node:fs')).readdirSync(long), []);
});

test('CLI: hint runs as a shell command, sends literal text once', async (t) => {
  const { dm, sent } = setup(t);
  const { hint } = await dm.issue('s1', 'q1');
  const text = `It's "chart B" $(touch /nonexistent) \`id\` $HOME \\n\nsecond line`;
  const first = await runHint(hint, text);
  assert.deepEqual(first, { code: 0, stdout: `${OK}\n`, stderr: '' });
  assert.deepEqual(sent, [{ sessionId: 's1', questionId: 'q1', message: text }]);
  const again = await runHint(hint, 'replay');
  assert.deepEqual(again, { code: 1, stdout: '', stderr: `${REJECTED}\n` });
  assert.equal(sent.length, 1);
});

test('CLI: paths with quotes and spaces are shell-quoted', async (t) => {
  const base = mkdtempSync(join(tmpdir(), "d m'q-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const { dm, sent } = setup(t, { baseDir: base });
  const { hint } = await dm.issue('s1', 'q1');
  assert.equal(parseHint(hint).path.startsWith(base), true);
  assert.equal((await runHint(hint, 'quoted ok')).code, 0);
  assert.deepEqual(sent.map((r) => r.message), ['quoted ok']);
  assert.equal(shellQuote("a'b"), `'a'\\''b'`);
});

test('CLI: fixed feedback for forged, empty, too long, failed and unavailable', async (t) => {
  const { dm, sent, setResult } = setup(t);
  const { hint } = await dm.issue('s1', 'q1');
  const { key, path } = parseHint(hint);
  const node = shellQuote(process.execPath);
  const cli = `${node} ${shellQuote(CLIENT_PATH)}`;
  const forged = randomBytes(32).toString('hex');

  let r = await sh(`${cli} ${shellQuote(path)} <<'E'\nhi\nE`, { AOE_DM_KEY: forged });
  assert.deepEqual(r, { code: 1, stdout: '', stderr: `${REJECTED}\n` });

  r = await sh(`${cli} ${shellQuote(path)} </dev/null`, { AOE_DM_KEY: key });
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'Reply not sent: the reply text on stdin is empty.\n');

  r = await sh(`head -c ${MAX_MESSAGE_CHARS + 1} /dev/zero | tr '\\0' a | ${cli} ${shellQuote(path)}`, { AOE_DM_KEY: key });
  assert.equal(r.code, 1);
  assert.equal(r.stderr, `Reply not sent: the reply text is longer than ${MAX_MESSAGE_CHARS} characters.\n`);

  r = await sh(`head -c 40000 /dev/zero | tr '\\0' a | ${cli} ${shellQuote(path)}`, { AOE_DM_KEY: key });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /longer than/);

  r = await sh(`printf 'a\\001b' | ${cli} ${shellQuote(path)}`, { AOE_DM_KEY: key });
  assert.equal(r.stderr, 'Reply not sent: the reply text contains unsupported characters.\n');

  for (const [env, args] of [[{}, shellQuote(path)], [{ AOE_DM_KEY: 'nothex' }, shellQuote(path)],
    [{ AOE_DM_KEY: key }, 'relative.sock'], [{ AOE_DM_KEY: key }, `${shellQuote(path)} extra`]]) {
    r = await sh(`echo hi | ${cli} ${args}`, env);
    assert.equal(r.code, 2);
    assert.equal(r.stderr, 'Reply not sent: run the exact command from the prompt, with the reply text on stdin.\n');
  }
  assert.equal(sent.length, 0, 'no client-side failure reached send or consumed the key');

  setResult(false);
  r = await runHint(hint, 'not confirmed');
  assert.deepEqual(r, { code: 1, stdout: '', stderr: `${FAILED}\n` });
  assert.equal(sent.length, 1);

  r = await sh(`echo hi | ${cli} ${shellQuote(join(dirname(path), 'gone.sock'))}`, { AOE_DM_KEY: key });
  assert.deepEqual(r, { code: 1, stdout: '', stderr: 'Reply not sent: the AoE Channels reply service is unavailable.\n' });
  for (const s of [r.stdout, r.stderr]) assert.doesNotMatch(s, new RegExp(key));
});
