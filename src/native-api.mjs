// Load and resolve one native AoE card (approval or AskUserQuestion form).
//
// loadRequest re-checks AoE 1.28's acp_events.db read-only: the exact request
// (session, kind, nonce, created_at) must still be pending under readNative's
// rules (resolved, cancelled, turn end and session reset all count as gone),
// then its raw approval/elicitation object is returned.
//
// resolveRequest posts a validated answer to the local daemon, exactly as the
// dashboard does (web/src/hooks/useAcpSession.ts):
//   POST /api/sessions/{id}/acp/approvals/{nonce}    {decision, option_id?}
//   POST /api/sessions/{id}/acp/elicitations/{nonce} {action, answers?}
// authenticated with `Authorization: Bearer <serve.token>` from AoE's app dir
// (the directory holding acp_events.db). Only 127.0.0.1, one attempt, no
// proxy, no redirects, a hard deadline. Persistent ("always") approval
// options are refused: AoE would otherwise add a permission rule.

import { request as httpRequest } from "node:http";
import { open } from "node:fs/promises";
import { constants as FS } from "node:fs";
import { dirname, join } from "node:path";
import { readNative } from "./native.mjs";

const SESSION_RE = /^[A-Za-z0-9_-]{1,128}$/;
const NONCE_RE = /^[0-9a-f]{32}$/; // hex::encode_lower of 16 random bytes
const TOKEN_RE = /^(?:[0-9A-Fa-z]{32}){1,2}$/; // is_valid_token_format: 32 or 64
const MAX_ROW = 256 * 1024;
const MAX_BODY = 64 * 1024;
const DEADLINE_MS = 5000;
const ONCE = { allow_once: "Allow", reject_once: "Deny" };

const KINDS = {
  approval: { disc: "ApprovalRequested", key: "approval", route: "approvals" },
  question: { disc: "ElicitationRequested", key: "elicitation", route: "elicitations" },
};

function validRef(ref) {
  return (
    ref !== null &&
    typeof ref === "object" &&
    typeof ref.sessionId === "string" &&
    SESSION_RE.test(ref.sessionId) &&
    typeof ref.nonce === "string" &&
    NONCE_RE.test(ref.nonce) &&
    Object.hasOwn(KINDS, ref.kind) &&
    Number.isSafeInteger(ref.createdAt)
  );
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * @returns {Promise<object|null>} raw approval or elicitation if exactly this request is still pending
 */
export async function loadRequest(path, ref) {
  if (typeof path !== "string" || !path || !validRef(ref)) return null;
  const snap = await readNative(path, [ref.sessionId], Date.now());
  const live = snap?.pending.some(
    (p) => p.sessionId === ref.sessionId && p.kind === ref.kind && p.nonce === ref.nonce && p.createdAt === ref.createdAt,
  );
  if (!live) return null;
  const { disc, key } = KINDS[ref.kind];
  let db = null;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(path, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT json_extract(event_json, '$.${disc}.${key}') AS obj FROM acp_events` +
          " INDEXED BY idx_acp_events_session_discriminant_seq" +
          ` WHERE session_id = ? AND discriminant = '${disc}' AND created_at = ?` +
          ` AND json_extract(event_json, '$.${disc}.${key}.nonce') = ? LIMIT 2`,
      )
      .all(ref.sessionId, ref.createdAt, ref.nonce);
    if (rows.length !== 1 || typeof rows[0].obj !== "string" || rows[0].obj.length > MAX_ROW) return null;
    const obj = JSON.parse(rows[0].obj);
    if (!isObj(obj) || obj.nonce !== ref.nonce || obj.resolved != null) return null;
    return obj;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

// The body must answer exactly this request, without persistence.
function checkBody(kind, req, body) {
  if (!isObj(body)) return false;
  const keys = Object.keys(body);
  if (kind === "approval") {
    if (body.decision === "Cancelled") return keys.length === 1;
    // Always name a one-time option: without option_id AoE may fall back to an
    // allow_always/reject_always option (pick_option_id).
    if (keys.length !== 2 || typeof body.option_id !== "string") return false;
    const opt = Array.isArray(req.options) ? req.options.find((o) => o?.option_id === body.option_id) : null;
    return !!opt && ONCE[opt.kind] === body.decision;
  }
  if (req.mode !== undefined && req.mode !== "form") return false;
  if (body.action === "decline" || body.action === "cancel") return keys.length === 1;
  if (body.action !== "accept" || keys.length !== 2 || !isObj(body.answers)) return false;
  const fields = new Set((Array.isArray(req.questions) ? req.questions : []).map((q) => q?.field_key));
  return Object.entries(body.answers).every(
    ([k, v]) =>
      fields.has(k) &&
      (typeof v === "string" ||
        typeof v === "boolean" ||
        Number.isFinite(v) ||
        (Array.isArray(v) && v.every((x) => typeof x === "string"))),
  );
}

// serve.token beside acp_events.db: regular file, not a symlink, owned by us, 0600-style.
async function readToken(path) {
  let fh = null;
  try {
    fh = await open(join(dirname(path), "serve.token"), FS.O_RDONLY | FS.O_NOFOLLOW | (FS.O_NONBLOCK ?? 0));
    const st = await fh.stat();
    if (!st.isFile() || st.size > 256 || (st.mode & 0o077) !== 0) return null;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return null;
    const token = (await fh.readFile("utf8")).trim();
    return TOKEN_RE.test(token) ? token : null;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

function post(port, urlPath, token, payload) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: urlPath,
        agent: false, // fresh socket, no keep-alive, no env proxy agent
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        res.resume(); // discard the body; the status is the answer
        done(res.statusCode ?? 0);
      },
    );
    const timer = setTimeout(() => {
      done(0);
      req.destroy();
    }, DEADLINE_MS);
    req.on("error", () => done(0));
    req.end(payload);
  });
}

/**
 * @returns {Promise<'ok'|'stale'|'invalid'|'unknown'>}
 */
export async function resolveRequest(path, ref, body, { port = 8080 } = {}) {
  if (typeof path !== "string" || !path || !validRef(ref)) return "invalid";
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "invalid";
  const req = await loadRequest(path, ref);
  if (!req) return "stale";
  if (!checkBody(ref.kind, req, body)) return "invalid";
  const payload = JSON.stringify(body);
  if (Buffer.byteLength(payload) > MAX_BODY) return "invalid";
  const token = await readToken(path);
  if (!token) return "unknown";
  const urlPath = `/api/sessions/${ref.sessionId}/acp/${KINDS[ref.kind].route}/${ref.nonce}`;
  const status = await post(port, urlPath, token, payload);
  if (status === 200 || status === 204) return "ok";
  if (status === 404 || status === 410) return "stale"; // PendingTargetGone or session gone
  if (status === 400 || status === 422) return "invalid";
  return "unknown"; // timeout, network error, auth, redirect, server error
}
