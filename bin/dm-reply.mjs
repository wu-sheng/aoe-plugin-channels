#!/usr/bin/env node
// AoE Channels DM reply client. Run only the exact command given in a Slack DM prompt:
//
//   AOE_DM_KEY=<key> node bin/dm-reply.mjs <socket> <<'AOE_DM_REPLY'
//   reply text
//   AOE_DM_REPLY
//
// Reads plain text from stdin and sends {key, message} once to the worker's private socket. The
// worker decides the destination from the single-use key. Output is a fixed status line.

import { connect } from 'node:net';
import { isAbsolute } from 'node:path';
import { KEY_ENV, KEY_RE, MAX_MESSAGE_CHARS, MAX_REQUEST_BYTES, normalizeMessage } from '../src/dm-return.mjs';

const MAX_STDIN_BYTES = MAX_MESSAGE_CHARS * 4 + 1024;
const MAX_RESPONSE_BYTES = 256;
const TIMEOUT_MS = 30_000;

const TEXT = {
  ok: 'Reply sent to Slack.',
  rejected: 'Reply not sent: this reply command is invalid, expired or already used.',
  failed: 'Reply not confirmed by Slack. This reply command cannot be used again.',
  empty: 'Reply not sent: the reply text on stdin is empty.',
  too_long: `Reply not sent: the reply text is longer than ${MAX_MESSAGE_CHARS} characters.`,
  invalid: 'Reply not sent: the reply text contains unsupported characters.',
  usage: 'Reply not sent: run the exact command from the prompt, with the reply text on stdin.',
  unavailable: 'Reply not sent: the AoE Channels reply service is unavailable.',
};

function done(status) {
  if (status === 'ok') {
    process.stdout.write(`${TEXT.ok}\n`);
    process.exitCode = 0;
  } else {
    process.stderr.write(`${TEXT[status] ?? TEXT.unavailable}\n`);
    process.exitCode = status === 'usage' ? 2 : 1;
  }
}

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_STDIN_BYTES) return null; // leaving the loop destroys stdin
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function request(path, line) {
  return new Promise((resolve) => {
    let sent = false;
    let settled = false;
    let buf = '';
    const sock = connect({ path });
    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(status);
    };
    const timer = setTimeout(() => finish(sent ? 'failed' : 'unavailable'), TIMEOUT_MS);
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      sent = true;
      sock.end(line);
    });
    sock.on('data', (s) => {
      buf += s;
      if (buf.length > MAX_RESPONSE_BYTES) finish(sent ? 'failed' : 'unavailable');
    });
    sock.on('error', () => finish(sent ? 'failed' : 'unavailable'));
    sock.on('close', () => {
      let status;
      try { status = JSON.parse(buf.trim()).status; } catch {}
      if (status === 'bad') status = 'usage';
      finish(['ok', 'rejected', 'failed', 'usage'].includes(status) ? status : sent ? 'failed' : 'unavailable');
    });
  });
}

async function main() {
  const key = process.env[KEY_ENV];
  delete process.env[KEY_ENV];
  const path = process.argv[2];
  if (process.argv.length !== 3 || typeof key !== 'string' || !KEY_RE.test(key) ||
      typeof path !== 'string' || !isAbsolute(path) || process.stdin.isTTY) {
    return done('usage');
  }
  const raw = await readStdin();
  if (!raw) return done('too_long');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    return done('invalid');
  }
  const norm = normalizeMessage(text);
  if (!norm.ok) return done(norm.error);
  const line = `${JSON.stringify({ key, message: norm.message })}\n`;
  if (Buffer.byteLength(line) > MAX_REQUEST_BYTES) return done('too_long');
  done(await request(path, line));
}

main().catch(() => done('unavailable'));
