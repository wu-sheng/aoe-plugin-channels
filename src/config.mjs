// Resolve runtime configuration.
//
// Secrets (the two Slack tokens) come from a user-only credentials file OUTSIDE
// the repository and outside AoE's config, so they are never committed, never
// written to config.toml, and never exported into the daemon's environment
// where every agent the daemon spawns would inherit them. The default path is
//   $XDG_CONFIG_HOME/aoe-channels/slack.json   (else ~/.config/aoe-channels/slack.json)
// overridable with AOE_CHANNELS_CREDENTIALS (a path, not a secret). The file
// must be a regular file owned by this user with mode 0600; anything else is
// refused (fail closed). Its contents are never logged.
//
// Non-secret routing (team, channel, allow-list, bounds) comes from plugin
// settings via the config.get host RPC.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULTS = {
  questionTtlMinutes: 1440,
  maxActiveQuestions: 200,
  dashboardWaitSeconds: 0,
  dashboardActivityWindowSeconds: 0, // 0 = adaptive delivery off (v0.2 behavior)
  slackActivityWindowSeconds: 300,
  blockingQuestionTimeoutSeconds: 1800,
  nativeRepliesPort: 8080,
};
const MAX_WINDOW_SECONDS = 86400;
const MAX_DASHBOARD_WAIT_SECONDS = 3600;
const EMPTY_CREDENTIALS = { botToken: "", appToken: "" };

function asString(v) {
  return typeof v === "string" ? v.trim() : "";
}

function asInt(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 0 (off) unless a whole number of seconds in 1..3600 is given. */
function asWaitSeconds(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) return DEFAULTS.dashboardWaitSeconds;
  return Math.min(n, MAX_DASHBOARD_WAIT_SECONDS);
}

/** Whole seconds in [min, MAX_WINDOW_SECONDS], else the default. */
function asSeconds(v, fallback, min = 0) {
  const n = Number(v);
  if (v === null || v === undefined || v === "" || !Number.isInteger(n) || n < min) return fallback;
  return Math.min(n, MAX_WINDOW_SECONDS);
}

/** The only supported search agent is "claude"; anything else is "" (off). Never a command. */
export function asSearchAgent(v) {
  return asString(v).toLowerCase() === "claude" ? "claude" : "";
}

/** An https origin (no path, query, fragment or credentials), else "". */
export function asOrigin(v) {
  const s = asString(v);
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return "";
    if (u.pathname !== "/" && u.pathname !== "") return "";
    return u.origin;
  } catch {
    return "";
  }
}

/** A TCP port in 1..65535, else the default. */
function asPort(v) {
  return Number.isInteger(v) && v >= 1 && v <= 65535 ? v : DEFAULTS.nativeRepliesPort;
}

function asStringList(v) {
  if (!Array.isArray(v)) return [];
  return v.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean);
}

export function credentialsPath(env = process.env) {
  const override = asString(env.AOE_CHANNELS_CREDENTIALS);
  if (override) return override;
  const base = asString(env.XDG_CONFIG_HOME) || join(homedir(), ".config");
  return join(base, "aoe-channels", "slack.json");
}

/**
 * Read `{ bot_token, app_token }` from the credentials file. Returns empty
 * tokens (fail closed) for any problem: missing file, wrong owner, loose
 * permissions, or malformed JSON. Never logs the path contents or token values.
 */
export function readCredentialsFile(path, { log = () => {} } = {}) {
  let st;
  try {
    st = statSync(path);
  } catch (err) {
    // Not configured yet is normal; only note genuine errors, by code only.
    if (err && err.code !== "ENOENT") log(`credentials file not readable (${err.code || "error"})`);
    return EMPTY_CREDENTIALS;
  }
  if (!st.isFile()) {
    log("credentials path is not a regular file; ignoring");
    return EMPTY_CREDENTIALS;
  }
  if (process.getuid && st.uid !== process.getuid()) {
    log("credentials file is not owned by this user; ignoring");
    return EMPTY_CREDENTIALS;
  }
  if ((st.mode & 0o077) !== 0) {
    log("credentials file must be mode 0600 (owner read/write only); ignoring");
    return EMPTY_CREDENTIALS;
  }
  let obj;
  try {
    obj = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    log("credentials file is not valid JSON; ignoring"); // never log the contents
    return EMPTY_CREDENTIALS;
  }
  if (!obj || typeof obj !== "object") return EMPTY_CREDENTIALS;
  return {
    botToken: asString(obj.bot_token),
    appToken: asString(obj.app_token),
  };
}

export async function loadConfig(host, { env = process.env, loadCredentials, log = () => {} } = {}) {
  const reader = loadCredentials ?? (() => readCredentialsFile(credentialsPath(env), { log }));
  const creds = reader() || EMPTY_CREDENTIALS;

  const get = async (key) => {
    try {
      return (await host.configGet(key)).value;
    } catch {
      return null;
    }
  };
  const [teamId, channelId, allowed, ttl, max, wait, webWindow, slackWindow, blockTimeout, url, searchAgent, nativeReplies, nativePort] = await Promise.all([
    get("team_id"),
    get("channel_id"),
    get("allowed_user_ids"),
    get("question_ttl_minutes"),
    get("max_active_questions"),
    get("dashboard_wait_seconds"),
    get("dashboard_activity_window_seconds"),
    get("slack_activity_window_seconds"),
    get("blocking_question_timeout_seconds"),
    get("dashboard_url"),
    get("session_search_agent"),
    get("native_replies"),
    get("native_replies_port"),
  ]);

  return {
    botToken: asString(creds.botToken),
    appToken: asString(creds.appToken),
    teamId: asString(teamId),
    channelId: asString(channelId),
    allowedUserIds: asStringList(allowed),
    questionTtlMinutes: asInt(ttl, DEFAULTS.questionTtlMinutes),
    maxActiveQuestions: asInt(max, DEFAULTS.maxActiveQuestions),
    dashboardWaitSeconds: asWaitSeconds(wait),
    dashboardActivityWindowSeconds: asSeconds(webWindow, DEFAULTS.dashboardActivityWindowSeconds),
    slackActivityWindowSeconds: asSeconds(slackWindow, DEFAULTS.slackActivityWindowSeconds),
    blockingQuestionTimeoutSeconds: asSeconds(blockTimeout, DEFAULTS.blockingQuestionTimeoutSeconds, 1),
    dashboardUrl: asOrigin(url),
    sessionSearchAgent: asSearchAgent(searchAgent),
    nativeReplies: nativeReplies === true, // explicit opt in only
    nativeRepliesPort: asPort(nativePort),
  };
}
