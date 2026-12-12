// Read-only probe of AoE 1.28's local ACP event log for native blocking
// prompts: still-open ApprovalRequested (tool permission cards) and
// ElicitationRequested (AskUserQuestion forms), plus the latest real dashboard
// prompt across the given sessions.
//
// Only metadata leaves SQLite: seq, created_at (epoch ms), discriminant and the
// nonce. json_extract runs inside SQLite; question, option, tool and answer
// text are never selected. Every query is per session, bound, and forced onto
// AoE's (session_id, discriminant, seq) index, so cost tracks the number of
// matching rows after the last turn boundary, not the history size.
//
// Pending rules, mirroring AoE's reducer (src/acp/state.rs) and its restart
// cleanup (src/acp/supervisor/publish.rs):
//   - a request is resolved by a later *Resolved event with the same nonce
//     (Cancelled is a resolution too);
//   - SessionCleared and AgentSwitched drop every pending card;
//   - Stopped, AgentStartupError and IntegrationLost end the turn. ACP
//     permission and elicitation requests block the turn, so a card older than
//     the turn end has no live responder; treat it as gone.

const IDX = "INDEXED BY idx_acp_events_session_discriminant_seq";
const WEB_WINDOW_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 500;
const MAX_PER_SESSION = 20;
const RESET_KINDS = ["Stopped", "AgentStartupError", "IntegrationLost", "SessionCleared", "AgentSwitched"];

// Each MAX(seq) with an equality on discriminant is an O(log n) index probe.
const RESET_SQL =
  "SELECT MAX(" +
  RESET_KINDS.map(
    (k) => `COALESCE((SELECT MAX(seq) FROM acp_events ${IDX} WHERE session_id = ? AND discriminant = '${k}'), 0)`,
  ).join(", ") +
  ") AS s";

function requestSql(req, res, nonce, resNonce, extra) {
  return (
    `SELECT q.seq AS seq, q.created_at AS at, json_extract(q.event_json, '${nonce}') AS nonce` +
    ` FROM acp_events AS q ${IDX}` +
    ` WHERE q.session_id = ? AND q.discriminant = '${req}' AND q.seq > ?` +
    ` AND json_type(q.event_json, '${nonce}') = 'text'${extra}` +
    ` AND NOT EXISTS (SELECT 1 FROM acp_events AS r ${IDX}` +
    ` WHERE r.session_id = q.session_id AND r.discriminant = '${res}' AND r.seq > q.seq` +
    ` AND json_extract(r.event_json, '${resNonce}') = json_extract(q.event_json, '${nonce}'))` +
    ` ORDER BY q.seq ASC LIMIT ${MAX_PER_SESSION}`
  );
}

const APPROVAL_SQL = requestSql(
  "ApprovalRequested",
  "ApprovalResolved",
  "$.ApprovalRequested.approval.nonce",
  "$.ApprovalResolved.nonce",
  " AND json_extract(q.event_json, '$.ApprovalRequested.approval.resolved') IS NULL",
);

// Form mode only (older rows have no mode tag and are forms). URL-mode
// elicitations carry no options to answer.
const ELICITATION_SQL = requestSql(
  "ElicitationRequested",
  "ElicitationResolved",
  "$.ElicitationRequested.elicitation.nonce",
  "$.ElicitationResolved.nonce",
  " AND json_extract(q.event_json, '$.ElicitationRequested.elicitation.resolved') IS NULL" +
    " AND COALESCE(json_extract(q.event_json, '$.ElicitationRequested.elicitation.mode'), 'form') = 'form'",
);

// First seq inside the time window, via idx_acp_events_session_created_at.
const WINDOW_SEQ_SQL =
  "SELECT seq FROM acp_events INDEXED BY idx_acp_events_session_created_at" +
  " WHERE session_id = ? AND created_at >= ? ORDER BY created_at ASC LIMIT 1";

// Same predicates as src/dashboard.mjs PROMPT_SQL: a person in the dashboard,
// not synthesized, not relayed from another session or a plugin.
const WEB_SQL =
  `SELECT created_at AS at FROM acp_events ${IDX}` +
  " WHERE session_id = ? AND discriminant = 'UserPromptSent' AND seq >= ? AND created_at >= ?" +
  " AND json_extract(event_json, '$.UserPromptSent.origin') = 'dashboard'" +
  " AND COALESCE(json_extract(event_json, '$.UserPromptSent.synthesized'), 0) = 0" +
  " AND json_extract(event_json, '$.UserPromptSent.origin_session') IS NULL" +
  " AND json_extract(event_json, '$.UserPromptSent.origin_plugin') IS NULL" +
  " ORDER BY seq DESC LIMIT 1";

let loading = null;
function loadSqlite() {
  loading ??= import("node:sqlite").then(
    (m) => m.DatabaseSync ?? null,
    () => null,
  );
  return loading;
}

const int = (v) => {
  const n = typeof v === "bigint" ? Number(v) : v;
  return Number.isSafeInteger(n) ? n : null;
};

/**
 * @param {string} path acp_events.db file
 * @param {string[]} sessionIds live AoE session ids
 * @param {number} nowMs epoch ms
 * @returns {Promise<{webAt:number, pending:{sessionId:string, kind:'question'|'approval', nonce:string, createdAt:number}[]}|null>}
 */
export async function readNative(path, sessionIds, nowMs) {
  if (typeof path !== "string" || !path || !Array.isArray(sessionIds) || !Number.isSafeInteger(nowMs)) return null;
  const ids = [...new Set(sessionIds.filter((s) => typeof s === "string" && s && s.length <= 256))];
  if (ids.length > MAX_SESSIONS) return null;
  const DatabaseSync = await loadSqlite();
  if (!DatabaseSync) return null;
  let db = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const reset = db.prepare(RESET_SQL);
    const approvals = db.prepare(APPROVAL_SQL);
    const elicitations = db.prepare(ELICITATION_SQL);
    const windowSeq = db.prepare(WINDOW_SEQ_SQL);
    const web = db.prepare(WEB_SQL);
    const cutoff = nowMs - WEB_WINDOW_MS;
    let webAt = 0;
    const pending = [];
    db.exec("BEGIN"); // one consistent snapshot for all sessions
    try {
      for (const id of ids) {
        const after = int(reset.get(...RESET_KINDS.map(() => id))?.s) ?? 0;
        for (const [stmt, kind] of [
          [elicitations, "question"],
          [approvals, "approval"],
        ]) {
          for (const row of stmt.all(id, after)) {
            const createdAt = int(row.at);
            if (typeof row.nonce !== "string" || !row.nonce || row.nonce.length > 256 || createdAt === null) continue;
            pending.push({ sessionId: id, kind, nonce: row.nonce, createdAt });
          }
        }
        const from = int(windowSeq.get(id, cutoff)?.seq);
        if (from === null) continue; // nothing in the window
        const at = int(web.get(id, from, cutoff)?.at);
        if (at !== null && at > webAt && at <= nowMs + 60_000) webAt = at;
      }
    } finally {
      db.exec("COMMIT");
    }
    pending.sort((a, b) => a.createdAt - b.createdAt);
    return { webAt, pending };
  } catch {
    return null; // missing file, schema/index mismatch, locked, unreadable...
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}
