// Channel-agnostic core. Knows about AoE sessions, MCP tools and the durable
// correlation store; knows nothing about Slack. A channel adapter implements
// the small interface documented below and is injected.
//
// Channel interface:
//   isConfigured(): boolean
//   describe(): string                       // short label for messages/errors
//   teamId, channelId                        // the currently configured route
//   async postQuestion({ sessionId, questionId, text, sessionLabel }) -> { threadRef }
//   async postReply({ channelId, threadRef, text }) -> void
//   onHumanReply(cb)  // cb({ threadRef, userId, text, eventId, teamId, channelId })
//
// The adapter does channel-specific authorization (workspace, channel, allowed
// users, bot-loop prevention) before it calls `cb`. The core adds correlation,
// the team+channel binding, durable dedup (only once an event correlates), and
// the session-ownership scope checks below.

import { PendingFullError, PENDING_MAX_QUESTION_BYTES } from "./store.mjs";

const TOOL_ASK = "ask";
const TOOL_REPLY = "reply";

function textResult(text, isError = false) {
  const result = { content: [{ type: "text", text }] };
  if (isError) result.isError = true;
  return result;
}

/** Shortest prefix (>= 4 chars) of `id` that no other id shares; full id if none. */
export function shortestUniqueId(id, allIds) {
  const others = allIds.filter((x) => x && x !== id);
  for (let len = 4; len < id.length; len++) {
    const prefix = id.slice(0, len);
    if (!others.some((o) => o.startsWith(prefix))) return prefix;
  }
  return id;
}

class SlackDownError extends Error {}

export class ChannelService {
  /**
   * @param {object} opts
   * @param {import("./host.mjs").Host} opts.host
   * @param {import("./store.mjs").CorrelationStore} opts.store
   * @param {object} opts.channel adapter implementing the Channel interface
   * @param {object} opts.config { questionTtlMinutes, maxActiveQuestions, dashboardWaitSeconds }
   * @param {(msg: string) => void} [opts.log]
   * @param {() => string} opts.newId question-id generator
   * @param {import("./store.mjs").PendingStore} [opts.pending] dashboard-first state
   * @param {import("./dashboard.mjs").DashboardEvents} [opts.dashboard] read-only event view
   * @param {() => number} [opts.now]
   * @param {{setTimeout: Function, clearTimeout: Function}} [opts.timers]
   */
  constructor({ host, store, channel, config, log = () => {}, newId, pending, dashboard, now = Date.now, timers }) {
    this.host = host;
    this.store = store;
    this.channel = channel;
    this.config = config;
    this.log = log;
    this.newId = newId;
    this.pending = pending ?? null;
    this.dashboard = dashboard ?? null;
    this.now = now;
    this.timers = timers ?? { setTimeout, clearTimeout };
    this.deadlineTimers = new Map(); // questionId -> timer handle
    this.adaptive = null; // set by Adaptive (adaptive global delivery)
    channel.onHumanReply((reply) => this.#onHumanReply(reply));
  }

  #waitSeconds() {
    const n = Number(this.config.dashboardWaitSeconds);
    return this.pending && this.dashboard && Number.isInteger(n) && n > 0 ? n : 0;
  }

  #adaptiveOn() {
    return !!this.adaptive?.enabled() && !!this.dashboard;
  }

  /** Adaptive delivery is on and Slack is disconnected: notify nothing. undefined counts as connected. */
  #slackDown() {
    return this.#adaptiveOn() && this.channel.connected === false;
  }

  #downResult(name) {
    return textResult(
      `Slack is disconnected right now, so AoE Channels cannot ${name === TOOL_REPLY ? "send this follow-up" : "deliver this question"}. ` +
        "It was NOT recorded or sent, and any earlier pending question from this session is unchanged. " +
        "Ask the user directly in your chat response so they can answer in the AoE dashboard, then END YOUR TURN. " +
        "Do not retry this tool until the user says Slack is back.",
      true,
    );
  }

  tools() {
    const wait = this.#waitSeconds();
    const adaptive = this.#adaptiveOn();
    const askDescription = adaptive
      ? "Ask the human a question and get their answer back in this session. " +
        "Call this tool first; its result tells you what to do next, then END YOUR TURN. " +
        "AoE Channels posts the question to the configured team channel when the human seems to be away from the AoE " +
        "dashboard, and holds it while they are using the dashboard; an answer in the dashboard for this session " +
        "cancels it, and a reply in Slack arrives here as a new message. Set blocking=true only when you cannot " +
        "continue any useful work without the answer. " +
        "Use this only when you genuinely need a human decision, approval, or information you cannot obtain yourself."
      : wait > 0
        ? "Ask the human a question and get their answer back in this session. " +
          "Call this tool first; its result tells you what to show the user (the question, once) before you END YOUR TURN. " +
          `The human may answer in the AoE dashboard; if they do not within ${wait} seconds, the same question ` +
          "is posted to the configured team channel and a reply there is delivered to this session as a new message. " +
          "Use this only when you genuinely need a human decision, approval, or information you cannot obtain yourself."
        : "Ask a human a question in the configured team channel and get their answer back in this session. " +
          "Asynchronous: it returns a question_id immediately and you should END YOUR TURN. " +
          "When a human replies, their message is delivered to this session as a new message. " +
          "Use this only when you genuinely need a human decision, approval, or information you cannot obtain yourself.";
    const tools = [
      {
        name: TOOL_ASK,
        description: askDescription,
        inputSchema: {
          type: "object",
          properties: {
            question: {
              type: "string",
              description: "The question to post for a human to answer.",
            },
          },
          required: ["question"],
          additionalProperties: false,
        },
      },
    ];
    if (adaptive) {
      tools[0].inputSchema.properties.blocking = {
        type: "boolean",
        description:
          "Default false. true only if this choice prevents you from doing any further work until it is answered.",
      };
    }
    return tools.concat([
      {
        name: TOOL_REPLY,
        description:
          "Send a follow-up message into the thread of a question YOU asked from THIS session. " +
          "Use it to answer a human's follow-up or add context. Requires the question_id returned by ask.",
        inputSchema: {
          type: "object",
          properties: {
            question_id: {
              type: "string",
              description: "The question_id returned by a previous ask from this session.",
            },
            message: { type: "string", description: "The follow-up message to post into the thread." },
          },
          required: ["question_id", "message"],
          additionalProperties: false,
        },
      },
    ]);
  }

  listTools() {
    return { tools: this.tools() };
  }

  /**
   * Handle an MCP tool call. `sessionId` is the AUTHENTICATED caller session
   * from the host (never from tool arguments); null means the daemon's own
   * token, which has no session to answer, so we refuse.
   */
  async callTool({ sessionId, name, args }) {
    if (!sessionId) {
      return textResult("This tool must be called from within an AoE session.", true);
    }
    if (!this.channel.isConfigured()) {
      return textResult(
        "AoE Channels is not configured. Provide the Slack tokens in the credentials file and set " +
          "the team, channel and allowed users in the plugin settings, then restart the daemon.",
        true,
      );
    }
    args = args && typeof args === "object" ? args : {};
    if ((name === TOOL_ASK || name === TOOL_REPLY) && this.#slackDown()) return this.#downResult(name);
    try {
      if (name === TOOL_ASK) return await this.#ask(sessionId, args);
      if (name === TOOL_REPLY) return await this.#reply(sessionId, args);
      return textResult(`Unknown tool ${name}.`, true);
    } catch (err) {
      if (err instanceof SlackDownError) return this.#downResult(name);
      // Never surface raw channel/API error text to the agent.
      this.log(`tool ${name} failed`);
      return textResult(`The ${name} request could not be completed. Check the plugin worker log.`, true);
    }
  }

  /** Resolve a human-friendly label for the asking session: title, tool, short id. */
  async #sessionLabel(sessionId) {
    let sessions = [];
    try {
      sessions = await this.host.sessionsList();
    } catch {
      sessions = [];
    }
    return this.#labelFrom(sessions, sessionId);
  }

  labelFor(sessions, sessionId) {
    return this.#labelFrom(sessions ?? [], sessionId);
  }

  isLive(s) {
    return ChannelService.#isLive(s);
  }

  #labelFrom(sessions, sessionId) {
    const me = sessions.find((s) => s && s.id === sessionId);
    const title = (me?.title || "").trim() || "(untitled session)";
    const tool = (me?.tool || "").trim() || "agent";
    const ids = sessions.map((s) => s && s.id).filter(Boolean);
    const shortId = ids.length ? shortestUniqueId(sessionId, ids) : sessionId.slice(0, 8);
    return { title, tool, shortId };
  }

  async #ask(sessionId, args) {
    const question = typeof args.question === "string" ? args.question.trim() : "";
    if (!question) return textResult("`question` is required and must be a non-empty string.", true);
    if (this.#adaptiveOn()) return this.#askAdaptive(sessionId, question, args.blocking === true);
    if (this.#waitSeconds() > 0) return this.#askDashboardFirst(sessionId, question);
    const questionId = this.newId();
    await this.#postNow(sessionId, questionId, question);
    return textResult(this.#postedText(questionId));
  }

  #postedText(questionId) {
    return (
      `Posted your question to ${this.channel.describe()} (question_id=${questionId}).\n\n` +
      "This is asynchronous. END YOUR TURN now. When a human replies in that thread their " +
      "message will be delivered to this session, and you can continue then.\n" +
      `To send a follow-up into the same thread later, call \`reply\` with question_id=${questionId}.`
    );
  }

  /** Post to the current route and record the correlation (v0.1 behavior). */
  async #postNow(sessionId, questionId, question) {
    const sessionLabel = await this.#sessionLabel(sessionId);
    // Stamp the record with the route it was posted in, so a later config
    // change cannot route a reply into or out of this thread.
    const teamId = this.channel.teamId;
    const channelId = this.channel.channelId;
    if (this.#slackDown()) throw new SlackDownError(); // disconnected during the awaits above
    const { threadRef } = await this.channel.postQuestion({ sessionId, questionId, text: question, sessionLabel });
    await this.store.addQuestion({
      questionId,
      sessionId,
      teamId,
      channelId,
      threadRef,
      ttlMs: this.config.questionTtlMinutes * 60_000,
      maxQuestions: this.config.maxActiveQuestions,
    });
  }

  // ---- Dashboard-first wait ----
  //
  // Hold the question for dashboard_wait_seconds. At ask time record the
  // session's highest ACP event seq (baseline). At the deadline run ONE query:
  // a real dashboard prompt in this session after the baseline means the human
  // answered there, so Slack is never notified. Otherwise post once, with the
  // same question id, after rechecking route and session liveness. Unknown
  // (database unreadable) never posts: the session is told instead.

  // ---- Adaptive global delivery ----
  //
  // The policy (see adaptive.mjs) decides at ask time: immediate posts now
  // (replacing a held ask of this session); otherwise the question is held in
  // the same pending store as the v0.2 wait, and the adaptive poll decides
  // when (if ever) it is posted, always rechecking for a dashboard answer in
  // this session first.

  async #askAdaptive(sessionId, question, blocking) {
    let policy;
    try {
      policy = await this.adaptive.policy();
    } catch {
      policy = "wait";
    }
    if (policy !== "immediate") {
      return this.#askDashboardFirst(sessionId, question, { blocking, strong: policy === "strong" });
    }
    const outcome = await this.pending.transact((items) => {
      if (this.#slackDown()) return { down: true }; // recheck after the policy read: keep the earlier hold
      const existing = Object.keys(items).find((id) => items[id]?.session_id === sessionId) ?? null;
      if (existing && items[existing].posting_at) return { busy: existing };
      if (existing) delete items[existing];
      return { superseded: existing };
    });
    if (outcome.down) return this.#downResult(TOOL_ASK);
    if (outcome.busy) {
      return textResult(
        `Your previous question ${outcome.busy} is being posted to Slack right now. ` +
          "This question was not recorded or sent. Try again in a moment.",
        true,
      );
    }
    if (outcome.superseded) this.#clearTimer(outcome.superseded);
    const questionId = this.newId();
    await this.#postNow(sessionId, questionId, question);
    const lead = outcome.superseded
      ? `Your earlier question ${outcome.superseded} was withdrawn before reaching Slack; this one replaces it.\n`
      : "";
    return textResult(lead + this.#postedText(questionId));
  }

  /** Due-ness of a held question under the current adaptive policy. */
  // Strong is sticky per question: once seen while the user is active in the
  // dashboard, presence fading to weak never posts it. Ordinary questions then
  // wait for an explicit immediate policy (or expiry); blocking ones for the
  // blocking timeout, counted from creation.
  #heldDue(rec, policy) {
    if (policy === "immediate") return true;
    if (policy === "strong" && !rec.strong) rec.strong = true; // persisted by the enclosing transaction
    const t = this.now();
    const created = Number(rec.created_at) || 0;
    const waitDue = created + Number(this.config.dashboardWaitSeconds || 0) * 1000;
    if (rec.blocking) {
      const block = Number(this.config.blockingQuestionTimeoutSeconds) * 1000;
      return t >= (rec.strong ? created + block : waitDue);
    }
    return !rec.strong && t >= waitDue;
  }

  /** Adaptive poll: post every held question that is now due (at most once each). */
  async evaluateHeld(policy) {
    if (!this.pending || !this.#adaptiveOn() || this.#slackDown()) return;
    const ids = await this.pending.transact((items) => Object.keys(items).filter((id) => !items[id].posting_at));
    for (const id of ids) {
      await this.#onDeadline(id, (rec) => this.#heldDue(rec, policy)).catch(() => this.log("held question handling failed"));
    }
  }

  /** Adaptive delivery switched on or off: v0.2 timers only run while it is off. */
  async onModeChanged() {
    if (!this.pending) return;
    if (this.#adaptiveOn()) {
      this.stopTimers();
      return;
    }
    const ids = await this.pending.transact((items) => Object.keys(items).filter((id) => !items[id].posting_at));
    for (const id of ids) this.#schedule(id);
  }

  async #askDashboardFirst(sessionId, question, adaptive = null) {
    const wait = this.#waitSeconds();
    // Every failure below is an error for the agent: nothing is posted to
    // Slack early, and an earlier pending ask of this session stays as it was.
    const notSent =
      "It was NOT sent to Slack, and any earlier pending question from this session is unchanged.";
    if (Buffer.byteLength(question, "utf8") > PENDING_MAX_QUESTION_BYTES) {
      return textResult(
        `The question is too long to hold for the dashboard-first wait (limit ${PENDING_MAX_QUESTION_BYTES} bytes). ` +
          `${notSent} Shorten it and call ask again.`,
        true,
      );
    }
    let decision;
    try {
      decision = await this.pending.transact(async (items) => {
        const existing = Object.keys(items).find((id) => items[id]?.session_id === sessionId) ?? null;
        if (existing) {
          const rec = items[existing];
          if (rec.posting_at) return { kind: "busy", id: existing };
          // A retried call (same question while still pending) keeps its id and deadline.
          if (rec.question === question && (!adaptive || !!rec.blocking === adaptive.blocking)) {
            return { kind: "retry", id: existing };
          }
        }
        const baseline = await this.dashboard.baseline(sessionId);
        if (baseline === null) return { kind: "unavailable" }; // no change: the earlier ask survives
        // One pending ask per session: the newer one replaces it. If the new
        // state cannot be stored the transaction rolls back, restoring it.
        if (existing) delete items[existing];
        const id = this.newId();
        const t = this.now();
        items[id] = {
          session_id: sessionId,
          team_id: this.channel.teamId,
          channel_id: this.channel.channelId,
          question,
          created_at: t,
          deadline: t + wait * 1000,
          baseline,
          attempts: 0,
        };
        if (adaptive) Object.assign(items[id], { blocking: adaptive.blocking, strong: adaptive.strong });
        return { kind: "new", id, superseded: existing };
      });
    } catch (err) {
      const full = err instanceof PendingFullError;
      this.log(full ? "pending question budget exceeded" : "recording pending question failed");
      return textResult(
        (full
          ? "Too many questions are already waiting for the dashboard-first wait, so this one could not be recorded. "
          : "The question could not be recorded for the dashboard-first wait (plugin storage failed). ") +
          `${notSent} Ask the user directly in your chat response instead, or call ask again later.`,
        true,
      );
    }

    if (decision.kind === "busy") {
      return textResult(
        `Your previous question ${decision.id} is being posted to Slack right now. ` +
          "This question was not recorded or sent. Try again in a moment.",
        true,
      );
    }
    if (decision.kind === "unavailable") {
      this.log("event database unreadable at ask; question not held");
      return textResult(
        "The local AoE event database is not readable, so the dashboard-first wait cannot tell whether the " +
          `user answers in the dashboard. ${notSent} Ask the user directly in your chat response instead, ` +
          "or call ask again later.",
        true,
      );
    }

    const id = decision.id;
    const superseded = decision.superseded ?? null;
    if (superseded) this.#clearTimer(superseded);
    const lead = superseded
      ? `Your earlier question ${superseded} was withdrawn before reaching Slack; this one replaces it.\n`
      : "";
    if (adaptive) {
      this.adaptive.kick();
      return textResult(
        lead +
          `Question recorded (question_id=${id}). It has NOT been sent to Slack yet.\n\n` +
          "Now show the user this exact question once in your normal visible chat response " +
          "(skip this if you already wrote it in this turn; never repeat it):\n\n" +
          `${question}\n\n` +
          "Then END YOUR TURN and wait. If the user answers in the AoE dashboard, Slack is never notified. " +
          "If they appear to be away from the dashboard, this same question is posted once to " +
          `${this.channel.describe()} with question_id=${id}, and a reply in that thread arrives here as a new message. ` +
          `Once it is in Slack you can call \`reply\` with question_id=${id}.`,
      );
    }
    this.#schedule(id);
    return textResult(
      lead +
        `Question recorded (question_id=${id}). It has NOT been sent to Slack yet.\n\n` +
        "Now show the user this exact question once in your normal visible chat response " +
        "(skip this if you already wrote it in this turn; never repeat it):\n\n" +
        `${question}\n\n` +
        "Then END YOUR TURN and wait. If the user answers in the AoE dashboard within " +
        `${wait} seconds, Slack is never notified. Otherwise this same question is posted once to ` +
        `${this.channel.describe()} with question_id=${id}, and a reply in that thread arrives here as a new message. ` +
        `Once it is in Slack you can call \`reply\` with question_id=${id}.`,
    );
  }

  #schedule(id, atMs) {
    if (this.deadlineTimers.has(id)) return; // never double-arm (retries, reloads, restarts)
    const rec = this.pending?.items[id];
    const when = atMs ?? rec?.deadline ?? this.now();
    const ms = Math.max(0, Math.min(when - this.now(), 2 ** 31 - 1));
    const handle = this.timers.setTimeout(() => {
      this.deadlineTimers.delete(id);
      this.#onDeadline(id).catch(() => this.log("dashboard deadline handling failed"));
    }, ms);
    handle?.unref?.();
    this.deadlineTimers.set(id, handle);
  }

  #clearTimer(id) {
    const h = this.deadlineTimers.get(id);
    if (h !== undefined) this.timers.clearTimeout(h);
    this.deadlineTimers.delete(id);
  }

  async #notice(sessionId, text) {
    try {
      await this.host.sessionMessageSend(sessionId, `[AoE Channels] ${text}`);
    } catch {
      this.log("notice delivery failed");
    }
  }

  async #onDeadline(id, mayPost = null) {
    const ttlMs = this.config.questionTtlMinutes * 60_000;
    const decision = await this.pending.transact(async (items) => {
      const rec = items[id];
      if (!rec || rec.posting_at) return { kind: "none" };
      if (rec.team_id !== this.channel.teamId || rec.channel_id !== this.channel.channelId) {
        delete items[id];
        return { kind: "route", rec };
      }
      if (this.now() > rec.deadline + ttlMs) {
        delete items[id];
        return { kind: "expired", rec };
      }
      if (mayPost && !mayPost(rec)) return { kind: "hold" };
      if (this.#slackDown()) return { kind: "hold" }; // reconnect re-evaluates it
      const seen = await this.dashboard.sawDashboardPrompt(rec.session_id, rec.baseline);
      if (seen === true) {
        delete items[id];
        return { kind: "suppressed" };
      }
      if (seen !== false) {
        // Unknown: the human may have answered in the dashboard. Never post blind.
        delete items[id];
        return { kind: "unverified", rec };
      }
      rec.posting_at = this.now();
      rec.attempts = (Number(rec.attempts) || 0) + 1;
      return { kind: "post", rec: { ...rec } };
    });

    if (decision.kind === "route") {
      await this.#notice(
        decision.rec.session_id,
        `Question ${id} was not posted to Slack because the plugin's Slack route changed. Ask again if you still need an answer.`,
      );
      return;
    }
    if (decision.kind === "expired") {
      await this.#notice(decision.rec.session_id, `Question ${id} expired before it could be posted to Slack. Ask again if you still need an answer.`);
      return;
    }
    if (decision.kind === "unverified") {
      this.log("event database unreadable at deadline; question not posted");
      await this.#notice(
        decision.rec.session_id,
        `Question ${id} was not posted to Slack because the local AoE event database could not be read to check ` +
          "whether the user already answered in the dashboard. If they have not answered, ask them in your chat " +
          "response, or call ask again.",
      );
      return;
    }
    if (decision.kind !== "post") return;
    await this.#postPending(id, decision.rec);
  }

  /** A session from sessions.list that is not archived, trashed or deleted. */
  static #isLive(s) {
    if (!s || typeof s !== "object") return false;
    for (const k of ["archived", "trashed", "deleted"]) {
      if (s[k] === true || s[`is_${k}`] === true || s[`${k}_at`]) return false;
    }
    const status = String(s.status ?? s.state ?? "").toLowerCase();
    return !["archived", "trashed", "deleted"].includes(status);
  }

  async #postPending(id, rec) {
    const sessionId = rec.session_id;
    let sessions = null;
    try {
      sessions = await this.host.sessionsList();
    } catch {
      sessions = null;
    }
    // Things may have changed while sessions.list was in flight (lifecycle
    // event, route change, restart). Recheck everything, then post with no
    // await in between.
    let verdict;
    try {
      verdict = await this.pending.transact((items) => {
        const cur = items[id];
        if (!cur || cur.posting_at !== rec.posting_at || cur.session_id !== sessionId) return "gone";
        if (this.#slackDown()) {
          delete cur.posting_at; // nothing was sent: keep holding for after reconnect
          return "held";
        }
        let why = "ok";
        if (!this.channel.isConfigured() || cur.team_id !== this.channel.teamId || cur.channel_id !== this.channel.channelId) {
          why = "route";
        } else if (!sessions) {
          why = "unverified";
        } else if (!ChannelService.#isLive(sessions.find((s) => s && s.id === sessionId))) {
          why = "session_gone";
        }
        if (why !== "ok") delete items[id];
        return why;
      });
    } catch {
      verdict = "error";
    }
    if (verdict === "gone" || verdict === "held") return; // cancelled meanwhile, or Slack went down
    if (verdict === "session_gone") {
      // Archived, trashed or deleted (possibly while the worker was down).
      // Do not message it: that could revive an archived session.
      this.log("held question dropped: session no longer live");
      return;
    }
    if (verdict === "route") {
      await this.#notice(
        sessionId,
        `Question ${id} was not posted to Slack because the plugin's Slack route changed. Ask again if you still need an answer.`,
      );
      return;
    }
    if (verdict === "unverified" || verdict === "error") {
      if (verdict === "error") await this.pending.transact((items) => void delete items[id]).catch(() => {});
      this.log(`held question not posted (${verdict})`);
      await this.#notice(
        sessionId,
        `Question ${id} was not posted to Slack because AoE Channels could not verify this session. ` +
          "If the user has not answered, ask them in your chat response, or call ask again.",
      );
      return;
    }

    let threadRef;
    try {
      ({ threadRef } = await this.channel.postQuestion({
        sessionId,
        questionId: id,
        text: rec.question,
        sessionLabel: this.#labelFrom(sessions, sessionId),
      }));
    } catch {
      // A network failure may still have posted. Never retry (no ambiguous
      // duplicates); drop the hold and tell the session once.
      this.log("posting held question failed; not retried");
      await this.pending.transact((items) => void delete items[id]).catch(() => {});
      await this.#notice(
        sessionId,
        `Question ${id} could not be confirmed as posted to Slack and will not be retried, so it may or may not ` +
          "be in the channel. Replies to it will not reach this session. Ask again if you still need an answer.",
      );
      return;
    }
    let stored = true;
    try {
      await this.store.addQuestion({
        questionId: id,
        sessionId,
        teamId: rec.team_id,
        channelId: rec.channel_id,
        threadRef,
        ttlMs: this.config.questionTtlMinutes * 60_000,
        maxQuestions: this.config.maxActiveQuestions,
      });
    } catch {
      stored = false;
      this.log("question posted but its correlation could not be stored");
    }
    await this.pending.transact((items) => void delete items[id]).catch(() => this.log("clearing held question failed"));
    if (!stored) {
      await this.#notice(
        sessionId,
        `Question ${id} was posted to Slack, but replies to it cannot be routed back to this session. ` +
          "Do not ask it again; ask the user in your chat response if you need the answer here.",
      );
    }
  }

  /** False only when sessions.list shows the session is gone (a message could revive it). */
  async #mayNotify(sessionId) {
    try {
      const sessions = await this.host.sessionsList();
      return ChannelService.#isLive(sessions.find((s) => s && s.id === sessionId));
    } catch {
      return true;
    }
  }

  /** After a (re)start: re-arm held questions; settle any interrupted post. */
  async resumePending() {
    if (!this.pending) return;
    const ids = await this.pending.transact((items) => Object.keys(items));
    for (const id of ids) {
      const rec = this.pending.items[id];
      if (!rec) continue;
      if (!rec.posting_at) {
        if (!this.#adaptiveOn()) this.#schedule(id); // the adaptive poll handles it otherwise
        continue;
      }
      // A post was in flight when the worker stopped. If the correlation exists
      // it completed; otherwise we cannot know, so do not post again (at most once).
      const done = await this.store.getQuestion(id).catch(() => null);
      await this.pending.transact((items) => void delete items[id]);
      if (!done && (await this.#mayNotify(rec.session_id))) {
        await this.#notice(
          rec.session_id,
          `Question ${id} may not have reached Slack because the plugin restarted while posting it. Ask again if you still need an answer.`,
        );
      }
    }
  }

  /** Settings changed: held questions bound to an old route are cancelled. */
  async onRouteChanged() {
    if (!this.pending) return;
    const team = this.channel.teamId;
    const channel = this.channel.channelId;
    const dropped = await this.pending.transact((items) => {
      const out = [];
      for (const [id, rec] of Object.entries(items)) {
        if (rec.posting_at) continue;
        if (rec.team_id !== team || rec.channel_id !== channel) {
          delete items[id];
          out.push([id, rec.session_id]);
        }
      }
      return out;
    });
    for (const [id, sessionId] of dropped) {
      this.#clearTimer(id);
      await this.#notice(
        sessionId,
        `Question ${id} was not posted to Slack because the plugin's Slack route changed. Ask again if you still need an answer.`,
      );
    }
  }

  async #dropPendingForSession(sessionId) {
    if (!this.pending) return;
    const ids = await this.pending.transact((items) => {
      const out = [];
      for (const [id, rec] of Object.entries(items)) {
        if (rec.session_id === sessionId) {
          delete items[id];
          out.push(id);
        }
      }
      return out;
    });
    for (const id of ids) this.#clearTimer(id);
  }

  stopTimers() {
    for (const id of [...this.deadlineTimers.keys()]) this.#clearTimer(id);
  }

  async #reply(sessionId, args) {
    const questionId = typeof args.question_id === "string" ? args.question_id.trim() : "";
    const message = typeof args.message === "string" ? args.message.trim() : "";
    if (!questionId) return textResult("`question_id` is required.", true);
    if (!message) return textResult("`message` is required and must be non-empty.", true);

    const rec = await this.store.getQuestion(questionId);
    if (!rec && this.pending) {
      const held = await this.pending.transact((items) => items[questionId]?.session_id ?? null);
      if (held === sessionId) {
        return textResult(
          `Question ${questionId} has not been posted to Slack yet (dashboard-first wait), so it has no thread to reply in.`,
          true,
        );
      }
    }
    if (!rec) {
      return textResult(`No live question ${questionId}. It may have expired or never existed.`, true);
    }
    // Scope check: a session may only reply to its OWN question. No arbitrary
    // targeting, no unrelated forwards.
    if (rec.session_id !== sessionId) {
      return textResult(`Question ${questionId} does not belong to this session.`, true);
    }
    // The thread lives in the team + channel the question was posted in. If the
    // plugin was reconfigured since, that thread is no longer reachable here.
    if (rec.team_id !== this.channel.teamId || rec.channel_id !== this.channel.channelId) {
      return textResult(
        `Question ${questionId} was posted in a channel the plugin is no longer configured for; cannot reply.`,
        true,
      );
    }
    if (this.#slackDown()) return this.#downResult(TOOL_REPLY);
    await this.channel.postReply({ channelId: rec.channel_id, threadRef: rec.thread_ref, text: message });
    return textResult(`Follow-up sent to the thread for ${questionId}.`);
  }

  async #onHumanReply({ threadRef, userId, text, eventId, teamId, channelId }) {
    try {
      // Correlate first: the reply must match a known thread in the same team
      // and channel. Only a correlated event is de-duplicated, so uncorrelated
      // noise never consumes the dedup ring.
      const rec = await this.store.findByThreadRef(threadRef, { teamId, channelId });
      if (!rec) return; // unrelated thread, wrong route, or expired: never forward.

      if (eventId) {
        const fresh = await this.store.markSeen(eventId);
        if (!fresh) return; // a Socket Mode retry/redelivery of an event we handled.
      }

      const body =
        `[AoE Channels] A human (Slack user ${userId}) replied to your question ${rec.questionId}:\n\n` +
        `${text}\n\n` +
        `To answer their follow-up in the same Slack thread, call the \`reply\` tool with ` +
        `question_id="${rec.questionId}".`;
      try {
        await this.host.sessionMessageSend(rec.session_id, body);
      } catch (err) {
        const kind = err?.data?.kind;
        if (kind === "session_not_found" || kind === "session_archived" || kind === "session_trashed") {
          // The target session is gone: drop its correlations so we stop trying.
          await this.store.dropSession(rec.session_id);
          await this.#dropPendingForSession(rec.session_id);
        }
        this.log(`deliver to session failed (${kind ?? "error"})`);
      }
    } catch {
      this.log("handling human reply failed");
    }
  }

  /** React to host session lifecycle events (needs session.read). */
  async onLifecycle(params) {
    const kind = params?.kind;
    const sessionId = params?.session_id;
    if (!sessionId) return;
    if (kind === "deleted" || kind === "trashed" || kind === "archived") {
      await this.store.dropSession(sessionId);
      await this.#dropPendingForSession(sessionId);
    }
  }
}
