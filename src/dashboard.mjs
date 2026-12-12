// Optional, read-only view of AoE 1.28's local ACP event log, used only by the
// dashboard-first wait (dashboard_wait_seconds > 0). It answers two questions
// for ONE session, selecting only sequence numbers and a boolean:
//
//   baseline(session)          -> highest seq for that session right now
//   sawDashboardPrompt(s, seq) -> did a real dashboard user prompt arrive after seq?
//
// It never selects message text or event JSON; json_extract runs inside
// SQLite and only its comparison result leaves the database. Every query uses
// bound parameters, opens the file read-only, and closes it again, so a
// missing, locked, replaced or unreadable database returns null (unknown)
// instead of throwing. Callers treat null as "cannot tell": they never post
// to Slack on an unknown, and tell the agent instead.

import { homedir } from "node:os";
import { join } from "node:path";

const BASELINE_SQL = "SELECT COALESCE(MAX(seq), 0) AS s FROM acp_events WHERE session_id = ?";

// A real person typing in the AoE dashboard: origin=dashboard, not synthesized
// by AoE, and not relayed from another session or a plugin.
const PROMPT_SQL =
  "SELECT EXISTS(SELECT 1 FROM acp_events" +
  " WHERE session_id = ? AND seq > ? AND discriminant = 'UserPromptSent'" +
  " AND json_extract(event_json, '$.UserPromptSent.origin') = 'dashboard'" +
  " AND COALESCE(json_extract(event_json, '$.UserPromptSent.synthesized'), 0) = 0" +
  " AND json_extract(event_json, '$.UserPromptSent.origin_session') IS NULL" +
  " AND json_extract(event_json, '$.UserPromptSent.origin_plugin') IS NULL" +
  " LIMIT 1) AS hit";

export function eventsDbPath(env = process.env) {
  const xdg = typeof env.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : "";
  return join(xdg || join(homedir(), ".config"), "agent-of-empires", "acp_events.db");
}

export class DashboardEvents {
  /**
   * @param {object} opts
   * @param {string} opts.path database file
   * @param {Function} [opts.DatabaseSync] injectable for tests; loaded lazily from node:sqlite otherwise
   */
  constructor({ path, DatabaseSync } = {}) {
    this.path = path;
    // One shared load promise, so concurrent first queries all wait for the
    // same import instead of seeing a half-initialized null.
    this.loading = DatabaseSync ? Promise.resolve(DatabaseSync) : null;
  }

  #ctor() {
    // Imported only when the feature is used, so v0.1 setups never load it.
    this.loading ??= import("node:sqlite").then(
      (m) => m.DatabaseSync ?? null,
      () => null,
    );
    return this.loading;
  }

  async #query(sql, params) {
    const DatabaseSync = await this.#ctor();
    if (!DatabaseSync || !this.path) return null;
    let db = null;
    try {
      db = new DatabaseSync(this.path, { readOnly: true });
      return db.prepare(sql).get(...params) ?? null;
    } catch {
      return null; // missing file, no table, locked, permission change...
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }

  /** Highest seq recorded for the session (0 if none), or null if unknown. */
  async baseline(sessionId) {
    const row = await this.#query(BASELINE_SQL, [String(sessionId)]);
    if (!row) return null;
    const s = Number(row.s);
    return Number.isSafeInteger(s) && s >= 0 ? s : null;
  }

  /** true/false, or null when the database cannot be read. */
  async sawDashboardPrompt(sessionId, baseline) {
    if (!Number.isSafeInteger(baseline)) return null;
    const row = await this.#query(PROMPT_SQL, [String(sessionId), baseline]);
    if (!row) return null;
    return Number(row.hit) === 1;
  }
}
