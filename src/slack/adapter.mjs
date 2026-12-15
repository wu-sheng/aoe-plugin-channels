// Slack channel adapter. Implements the Channel interface the core expects and
// contains every Slack-specific concern: the web API (auth.test,
// chat.postMessage), Socket Mode wiring, mrkdwn escaping, and the fail-closed
// workspace / channel / user / bot-loop authorization of inbound events.
//
// Posting is gated on a verified auth: the adapter refuses to post until
// auth.test has confirmed the bot token belongs to the configured workspace,
// so a misconfigured or wrong-workspace token can never post anywhere.

import { SocketMode } from "./socketmode.mjs";
import { escapeMrkdwn } from "./escape.mjs";

const DEFAULT_BASE = "https://slack.com/api";
const API_TIMEOUT_MS = 10000;
// Native card buttons: action_id "native:<24 hex key>:<decimal index>" and a simple value.
const NATIVE_ACTION_RE = /^native:([0-9a-f]{24}):(0|[1-9][0-9]{0,3})$/;
const NATIVE_VALUE_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SLACK_TS_RE = /^[0-9]{1,12}\.[0-9]{1,9}$/;
const NATIVE_UPDATE_MAX = 2900;

export class SlackAdapter {
  /**
   * @param {object} opts
   * @param {string} opts.botToken  xoxb-... (secret, from the credentials file)
   * @param {string} opts.appToken  xapp-... (secret, from the credentials file)
   * @param {string} opts.teamId
   * @param {string} opts.channelId
   * @param {Iterable<string>} opts.allowedUserIds
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {(url:string)=>WebSocket} [opts.wsFactory]
   * @param {string} [opts.baseUrl]
   * @param {(msg:string)=>void} [opts.log]
   */
  constructor({
    botToken,
    appToken,
    teamId,
    channelId,
    allowedUserIds,
    fetchImpl = fetch,
    wsFactory,
    baseUrl = DEFAULT_BASE,
    log = () => {},
  }) {
    this.botToken = botToken || "";
    this.appToken = appToken || "";
    this.teamId = teamId || "";
    this.channelId = channelId || "";
    this.allowedUsers = new Set(allowedUserIds || []);
    this.fetchImpl = fetchImpl;
    this.baseUrl = baseUrl;
    this.log = log;
    this.wsFactory = wsFactory;

    this.botUserId = null;
    this.botId = null;
    this.authVerified = false; // posting is refused until this is true.
    this.replyHandler = () => {};
    this.activityHandler = null;
    this.nativeActionHandler = null;
    this.connectionHandler = () => {};
    this.socket = null;
  }

  /** True only with verified auth and a Socket Mode connection that has said hello. */
  get connected() {
    return this.authVerified && !!this.socket?.connected;
  }

  /** cb(): the Socket Mode connection state may have changed; read `connected`. */
  onConnectionChange(cb) {
    this.connectionHandler = cb;
  }

  isConfigured() {
    return Boolean(
      this.botToken && this.appToken && this.teamId && this.channelId && this.allowedUsers.size > 0,
    );
  }

  describe() {
    return `the configured Slack channel (${this.channelId})`;
  }

  onHumanReply(cb) {
    this.replyHandler = cb;
  }

  /** cb(tsMs): any new message (top-level or thread) by an allowed user in the channel. */
  onActivity(cb) {
    this.activityHandler = cb;
  }

  /**
   * cb({teamId,channelId,userId,threadRef,key,value}): one validated native
   * card button click (threadRef is the card's message ts). Never routed to
   * the ordinary reply handler; the controller checks key and value.
   */
  onNativeAction(cb) {
    this.nativeActionHandler = cb;
  }

  /**
   * Verify the bot token belongs to the configured workspace, then open the
   * Socket Mode connection. Fail closed: on any failure or workspace mismatch
   * `authVerified` stays false and the adapter will not post.
   */
  async start() {
    this.authVerified = false;
    if (!this.isConfigured()) {
      this.log(
        "Slack not configured (need the credentials file tokens, team_id, channel_id and at least " +
          "one allowed_user_id); not connecting.",
      );
      return false;
    }
    let auth;
    try {
      auth = await this.#api("auth.test", {});
    } catch {
      this.log("auth.test failed; not connecting and not posting");
      return false;
    }
    if (!auth.team_id || auth.team_id !== this.teamId) {
      this.log("auth.test workspace does not match configured team_id; refusing to start or post");
      return false;
    }
    this.botUserId = auth.user_id || null;
    this.botId = auth.bot_id || null;
    this.authVerified = true;

    this.socket = new SocketMode({
      appToken: this.appToken,
      fetchImpl: this.fetchImpl,
      wsFactory: this.wsFactory,
      baseUrl: this.baseUrl,
      log: this.log,
    });
    const socket = this.socket;
    this.socket.onEvent((payload) => this.#handleEvent(payload));
    this.socket.onInteractive((payload) => {
      if (this.socket === socket) this.#handleInteractive(payload);
    });
    this.socket.onState(() => {
      if (this.socket === socket) this.connectionHandler();
    });
    this.socket.start();
    return true;
  }

  stop() {
    this.authVerified = false;
    const socket = this.socket;
    this.socket = null;
    socket?.stop();
    if (socket) this.connectionHandler();
  }

  #handleEvent(payload) {
    // Fail closed on every check: wrong workspace, wrong channel, a bot/our own
    // message, an edit/delete, a non-reply, or a user not on the allow-list.
    if (!payload || payload.team_id !== this.teamId) return;
    const event = payload.event;
    if (!event || event.type !== "message") return;
    if (event.channel !== this.channelId) return;
    if (event.subtype) return; // bot_message, message_changed, message_deleted, ...
    if (event.bot_id) return; // posted by a bot (including us): no loops.
    if (!event.user || event.user === this.botUserId) return;
    if (!this.allowedUsers.has(event.user)) return; // allow-list, fail closed.
    // Presence signal only (Slack's own message time); never forwarded.
    const tsMs = Number(event.ts) * 1000;
    if (this.activityHandler && Number.isFinite(tsMs) && tsMs > 0) this.activityHandler(tsMs);

    if (this.#isDMRoute()) {
      // Direct-message route: top-level messages (picker commands) and thread
      // replies are both forwarded; the core decides what, if anything, to do.
      if (typeof event.ts !== "string" || !event.ts) return;
      this.replyHandler({
        teamId: payload.team_id,
        channelId: event.channel,
        userId: event.user,
        text: typeof event.text === "string" ? event.text : "",
        ts: event.ts,
        threadRef: typeof event.thread_ts === "string" && event.thread_ts ? event.thread_ts : null,
        eventId: payload.event_id || `${event.channel}:${event.ts}`,
      });
      return;
    }

    if (!event.thread_ts) return; // only replies inside a question thread.

    this.replyHandler({
      threadRef: event.thread_ts,
      userId: event.user,
      text: typeof event.text === "string" ? event.text : "",
      eventId: payload.event_id || `${event.channel}:${event.ts}`,
      teamId: payload.team_id,
      channelId: event.channel,
    });
  }

  /**
   * Validate a block_actions payload from a native card in our DM. Fail closed:
   * anything but one button click by the single allowed human, in the
   * connected workspace and configured DM, on a top-level message the bot
   * posted, is dropped. response_url and other payload URLs are never used.
   */
  #handleInteractive(p) {
    if (!this.nativeActionHandler || !p || p.type !== "block_actions") return;
    if (p.is_enterprise_install || p.view) return;
    const teamId = p.team?.id;
    const userId = p.user?.id;
    if (p.user?.team_id !== undefined && p.user.team_id !== teamId) return;
    const c = p.container;
    if (!c || c.type !== "message" || c.is_ephemeral) return;
    const channelId = c.channel_id;
    if (p.channel?.id !== channelId) return;
    if (!this.nativeAllowed({ teamId, channelId, userId })) return;
    if (userId === this.botUserId) return;

    const m = p.message;
    if (!m || !this.botUserId || m.user !== this.botUserId) return;
    if (this.botId && m.bot_id !== this.botId) return;
    const threadRef = c.message_ts;
    if (typeof threadRef !== "string" || !SLACK_TS_RE.test(threadRef) || m.ts !== threadRef) return;
    if (m.thread_ts !== undefined && m.thread_ts !== threadRef) return; // cards are top-level

    if (!Array.isArray(p.actions) || p.actions.length !== 1) return;
    const a = p.actions[0];
    if (!a || a.type !== "button" || typeof a.action_id !== "string") return;
    const match = NATIVE_ACTION_RE.exec(a.action_id);
    if (!match || typeof a.value !== "string" || !NATIVE_VALUE_RE.test(a.value)) return;

    const event = { teamId, channelId, userId, threadRef, key: match[1], value: a.value };
    // Individual menu changes are acknowledged by Socket Mode but never
    // submit an answer. Only the submit button carries the full selection.
    if (a.value === "submit") event.state = p.state?.values;
    try {
      Promise.resolve(this.nativeActionHandler(event)).catch(() => this.log("native action handler failed"));
    } catch {
      this.log("native action handler failed");
    }
  }

  /** dmAllowed, and the allow-list holds exactly this one user: native cards are single-user only. */
  nativeAllowed(e) {
    return this.allowedUsers.size === 1 && this.dmAllowed(e);
  }

  /** Post a native card (text and blocks built by native-card.mjs) top-level in the DM. */
  async postNative({ teamId, channelId, userId, text, blocks }) {
    this.#requireVerified();
    if (!this.nativeAllowed({ teamId, channelId, userId })) {
      throw new Error("Slack native route not allowed; refusing to post");
    }
    if (typeof text !== "string" || !text || !Array.isArray(blocks) || blocks.length === 0) {
      throw new Error("invalid native card");
    }
    const res = await this.#api("chat.postMessage", {
      channel: this.channelId,
      text,
      blocks,
      mrkdwn: false,
      parse: "none",
      unfurl_links: false,
      unfurl_media: false,
    });
    if (typeof res.ts !== "string" || !SLACK_TS_RE.test(res.ts)) throw new Error("chat.postMessage: no ts");
    return { threadRef: res.ts };
  }

  /** Replace a native card with escaped plain text, removing its buttons. */
  async updateNative({ teamId, channelId, userId, threadRef, text }) {
    this.#requireVerified();
    if (!this.nativeAllowed({ teamId, channelId, userId })) {
      throw new Error("Slack native route not allowed; refusing to update");
    }
    if (typeof threadRef !== "string" || !SLACK_TS_RE.test(threadRef)) throw new Error("invalid native card ref");
    const body = escapeMrkdwn(text).slice(0, NATIVE_UPDATE_MAX).replace(/&[a-z]*$/, "") || "Resolved.";
    await this.#api("chat.update", {
      channel: this.channelId,
      ts: threadRef,
      text: body,
      blocks: [{ type: "section", text: { type: "mrkdwn", text: body } }],
    });
  }

  async postQuestion({ questionId, text, sessionLabel }) {
    this.#requireVerified();
    const body = this.#questionText(questionId, text, sessionLabel);
    const res = await this.#api("chat.postMessage", {
      channel: this.channelId,
      text: body,
      unfurl_links: false,
      unfurl_media: false,
    });
    return { threadRef: res.ts };
  }

  async postReply({ channelId, threadRef, text }) {
    this.#requireVerified();
    const body = `*AoE Channels — agent follow-up*\n\n${escapeMrkdwn(text)}`;
    await this.#api("chat.postMessage", {
      channel: channelId || this.channelId,
      thread_ts: threadRef,
      text: body,
      unfurl_links: false,
      unfurl_media: false,
    });
  }

  /**
   * True when a direct-message event may be acted on right now: the route is
   * a configured D... channel, the event's workspace, channel and user match
   * the current settings, auth is verified and Socket Mode is connected.
   */
  dmAllowed(e) {
    if (!e || typeof e !== "object") return false;
    if (!this.isConfigured() || !this.#isDMRoute() || !this.connected) return false;
    if (e.teamId !== this.teamId || e.channelId !== this.channelId) return false;
    return typeof e.userId === "string" && this.allowedUsers.has(e.userId);
  }

  /**
   * Post escaped text into the configured DM channel: top-level by default,
   * or into `threadRef` when given. Refused unless dmAllowed for that route.
   * Returns { threadRef } (the posted message's ts, or the thread it went into).
   */
  async postDM({ teamId, channelId, userId, text, threadRef }) {
    this.#requireVerified();
    if (!this.dmAllowed({ teamId, channelId, userId })) {
      throw new Error("Slack DM route not allowed; refusing to post");
    }
    const body = {
      channel: this.channelId,
      text: escapeMrkdwn(text),
      unfurl_links: false,
      unfurl_media: false,
    };
    if (typeof threadRef === "string" && threadRef) body.thread_ts = threadRef;
    const res = await this.#api("chat.postMessage", body);
    return { threadRef: body.thread_ts || res.ts };
  }

  #isDMRoute() {
    return typeof this.channelId === "string" && this.channelId.startsWith("D");
  }

  /**
   * One plain top-level reminder that a session is blocked on the dashboard.
   * Carries no request text; replies to it are never routed anywhere.
   */
  async postReminder({ sessionId, sessionLabel, kind, waitedMinutes, dashboardUrl, route }) {
    this.#requireVerified();
    if (route && (route.team !== this.teamId || route.channel !== this.channelId)) {
      throw new Error("Slack route changed; reminder dropped");
    }
    const label = sessionLabel || {};
    const what = kind === "approval" ? "an approval" : "an answer";
    const base = dashboardBase(dashboardUrl);
    const link = base ? `\n<${base}/desktop#/session/${encodeURIComponent(sessionId)}|Open the session in the desktop>` : "";
    const mins = Math.round(waitedMinutes);
    const waiting = mins >= 1 ? `has been waiting ${mins} min for ${what}` : `is waiting for ${what}`;
    const text =
      `:hourglass: *AoE Channels — ${escapeMrkdwn(label.title || "(untitled session)")}* ` +
      `(\`${escapeMrkdwn(label.tool || "agent")}\`, session \`${escapeMrkdwn(label.shortId || "")}\`) ` +
      `${waiting}.\n` +
      `_Answer it in the AoE dashboard only; replies here are not delivered._${link}`;
    await this.#api("chat.postMessage", {
      channel: this.channelId,
      text,
      unfurl_links: false,
      unfurl_media: false,
    });
  }

  /**
   * One top-level reminder for a Remote Dev Desktop file request. Only generic
   * words, the session label (never for sensitive requests) and an opaque
   * https link with the validated id; no file names, titles or paths.
   */
  async postTransferReminder({ transferId, kind, sensitive, sessionLabel, dashboardUrl, route }) {
    this.#requireVerified();
    if (route && (route.team !== this.teamId || route.channel !== this.channelId)) {
      throw new Error("Slack route changed; reminder dropped");
    }
    if (!/^[0-9a-f]{32}$/.test(String(transferId))) throw new Error("bad transfer id");
    let origin = "";
    try {
      const u = new URL(String(dashboardUrl || ""));
      if (u.protocol === "https:" && !u.username && !u.password) origin = u.origin;
    } catch {
      origin = "";
    }
    const link = origin ? `\n<${origin}/desktop?transfer=${transferId}|Open the file request in the desktop>` : "";
    const what = kind === "download" ? "has files ready for you to download" : "is waiting for you to upload files";
    let who = "An agent session";
    if (!sensitive && sessionLabel) {
      who =
        `*${escapeMrkdwn(sessionLabel.title || "(untitled session)")}* ` +
        `(\`${escapeMrkdwn(sessionLabel.tool || "agent")}\`, session \`${escapeMrkdwn(sessionLabel.shortId || "")}\`)`;
    }
    const text =
      `:file_folder: *AoE Channels — file request*\n${who} ${what}.\n` +
      `_Use the desktop to respond; replies here are not delivered._${link}`;
    await this.#api("chat.postMessage", { channel: this.channelId, text, unfurl_links: false, unfurl_media: false });
  }

  #requireVerified() {
    if (!this.authVerified) {
      throw new Error("Slack auth not verified; refusing to post");
    }
  }

  #questionText(questionId, text, sessionLabel) {
    const label = sessionLabel || {};
    const title = escapeMrkdwn(label.title || "(untitled session)");
    const tool = escapeMrkdwn(label.tool || "agent");
    const shortId = escapeMrkdwn(label.shortId || "");
    return (
      ":speech_balloon: *AoE Channels — a question from an agent session*\n" +
      `> *${title}*  ·  tool: \`${tool}\`  ·  session \`${shortId}\`\n` +
      `> ref: \`${questionId}\`\n` +
      "_Reply in this thread to answer. Only configured users are delivered to the session._\n\n" +
      escapeMrkdwn(text)
    );
  }

  async #api(method, body) {
    const res = await this.fetchImpl(`${this.baseUrl}/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    const json = await res.json();
    if (!json || !json.ok) {
      // json.error is a Slack error code (e.g. channel_not_found), not a secret,
      // but the caller logs only a generic failure and never this message.
      throw new Error(`${method}: ${json ? json.error : "no response body"}`);
    }
    return json;
  }
}

/** http(s) origin and path only: no credentials, query or fragment ever reach Slack. */
function dashboardBase(url) {
  let u;
  try {
    u = new URL(String(url || ""));
  } catch {
    return "";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  const out = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  return /[<>|\s]/.test(out) ? "" : out;
}
