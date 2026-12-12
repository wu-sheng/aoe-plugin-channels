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
// Direct-message routes (a configured channel id starting with "D") also use:
//   dmAllowed(e): boolean                    // team/channel/user/auth/connected, now
//   async postDM({ teamId, channelId, userId, text, threadRef? }) -> { threadRef }
// and the adapter forwards every trusted DM (top-level or thread) to the same
// callback with { teamId, channelId, userId, text, ts, threadRef|null, eventId }.
//
// The adapter does channel-specific authorization (workspace, channel, allowed
// users, bot-loop prevention) before it calls `cb`. The core adds correlation,
// the team+channel binding, durable dedup (only once an event correlates), and
// the session-ownership scope checks below.

import { PendingFullError, PENDING_MAX_QUESTION_BYTES } from "./store.mjs";
import { Picker } from "./picker.mjs";

const TOOL_ASK = "ask";
const TOOL_REPLY = "reply";
const DM_QUEUE_MAX = 64; // direct messages waiting for serial handling
const GONE_KINDS = new Set(["session_not_found", "session_archived", "session_trashed"]);

function isDMChannel(channelId) {
  return typeof channelId === "string" && channelId.startsWith("D");
}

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
class RouteChangedError extends Error {}

const ROUTE_CHANGED_ASK =
  "The plugin's Slack route (workspace or channel) changed while this question was being prepared, so it was " +
  "NOT posted or recorded anywhere. Call `ask` again to post it to the current route, or ask the user directly " +
  "in your chat response.";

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
    this.dmQueue = []; // trusted DM events, handled one at a time
    this.dmRunning = false;
    // Optional fallback for sessions without the MCP reply tool (set by the
    // worker in production): a DMReturn instance, and a predicate taking the
    // sessions.list entry and returning false when the reply tool is missing.
    this.dmReturn = null;
    this.replyToolAvailable = null;
    this.nativeReplies = null; // NativeReplies (set by the worker): native cards in the bot DM
    this.picker = new Picker(this);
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

  /** The route (team + channel) the adapter posts to right now. */
  #route() {
    return { teamId: this.channel.teamId, channelId: this.channel.channelId };
  }

  /** Synchronous: still configured and still on exactly this route. */
  #routeIs(route) {
    return (
      !!route &&
      this.channel.isConfigured() &&
      route.teamId === this.channel.teamId &&
      route.channelId === this.channel.channelId
    );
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
    if (isDMChannel(this.channel.channelId)) {
      tools[0].description +=
        " For a follow-up clarification in an existing Slack conversation you MUST pass the question_id from " +
        "that conversation's message (or call `reply` with that question_id instead); the question is then " +
        "posted into that exact thread. Omit question_id only for an independent question, which starts a new thread.";
      tools[0].inputSchema.properties.question_id = {
        type: "string",
        description:
          "For a follow-up clarification in a Slack conversation: you MUST pass the question_id from that " +
          "message (or use `reply` with that id). The question goes into that exact thread. " +
          "Independent questions omit it.",
      };
    }
    return tools.concat([
      {
        name: TOOL_REPLY,
        description: isDMChannel(this.channel.channelId)
          ? "Send a message into the Slack thread of a question YOU asked from THIS session, or into a Slack " +
            "direct-message conversation linked to THIS session. Use it for every answer to a human's message and " +
            "for any follow-up question, so it stays in the same thread. Requires the question_id returned by ask " +
            "or given in the delivered direct message."
          : "Send a follow-up message into the thread of a question YOU asked from THIS session. " +
            "Use it to answer a human's follow-up or add context. Requires the question_id returned by ask.",
        inputSchema: {
          type: "object",
          properties: {
            question_id: {
              type: "string",
              description: isDMChannel(this.channel.channelId)
                ? "The question_id returned by a previous ask from this session, or given in a delivered direct message."
                : "The question_id returned by a previous ask from this session.",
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
      if (err instanceof RouteChangedError) return textResult(ROUTE_CHANGED_ASK, true);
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
    // Snapshot the destination before any await: a new question is only ever
    // posted or held for the route that was current when ask was called.
    const route = this.#route();
    const question = typeof args.question === "string" ? args.question.trim() : "";
    if (!question) return textResult("`question` is required and must be a non-empty string.", true);
    // A follow-up in an existing DM-route thread. Present at all (even empty)
    // means "this thread": never fall back to a new thread or guess one.
    if (Object.hasOwn(args, "question_id")) {
      if (isDMChannel(this.channel.channelId)) {
        return this.#askFollowUp(sessionId, args.question_id, question);
      }
      // The route is no longer a DM (settings changed): never open a new
      // channel thread for a stale follow-up ID.
      return textResult(
        "This question_id belongs to a DM thread, but the Slack route is no longer a DM. " +
          "Nothing was posted. Call `ask` without question_id to start a new thread.",
        true,
      );
    }
    if (this.#adaptiveOn()) return this.#askAdaptive(sessionId, question, args.blocking === true, route);
    if (this.#waitSeconds() > 0) return this.#askDashboardFirst(sessionId, question, null, route);
    const questionId = this.newId();
    await this.#postNow(sessionId, questionId, question, route);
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

  /**
   * Post to `route` (snapshotted at ask time) and record the correlation
   * (v0.1 behavior). Throws RouteChangedError, posting nothing, if the
   * adapter's route is no longer `route` once the label lookup is done.
   */
  async #postNow(sessionId, questionId, question, route) {
    const sessionLabel = await this.#sessionLabel(sessionId);
    // Stamp the record with the route it was posted in, so a later config
    // change cannot route a reply into or out of this thread.
    const { teamId, channelId } = route;
    if (this.#slackDown()) throw new SlackDownError(); // disconnected during the awaits above
    // postQuestion posts to the adapter's current route, read synchronously
    // on entry: no await between this check and that call.
    if (!this.#routeIs(route)) throw new RouteChangedError();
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

  async #askAdaptive(sessionId, question, blocking, route) {
    let policy;
    try {
      policy = await this.adaptive.policy();
    } catch {
      policy = "wait";
    }
    if (!this.#routeIs(route)) return textResult(ROUTE_CHANGED_ASK, true); // changed during the policy read
    if (policy !== "immediate") {
      return this.#askDashboardFirst(sessionId, question, { blocking, strong: policy === "strong" }, route);
    }
    const outcome = await this.pending.transact((items) => {
      if (this.#slackDown()) return { down: true }; // recheck after the policy read: keep the earlier hold
      if (!this.#routeIs(route)) return { route: true }; // keep the earlier hold; onRouteChanged settles it
      const existing = Object.keys(items).find((id) => items[id]?.session_id === sessionId) ?? null;
      if (existing && items[existing].posting_at) return { busy: existing };
      if (existing) delete items[existing];
      return { superseded: existing };
    });
    if (outcome.down) return this.#downResult(TOOL_ASK);
    if (outcome.route) return textResult(ROUTE_CHANGED_ASK, true);
    if (outcome.busy) {
      return textResult(
        `Your previous question ${outcome.busy} is being posted to Slack right now. ` +
          "This question was not recorded or sent. Try again in a moment.",
        true,
      );
    }
    if (outcome.superseded) this.#clearTimer(outcome.superseded);
    const questionId = this.newId();
    await this.#postNow(sessionId, questionId, question, route);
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

  async #askDashboardFirst(sessionId, question, adaptive, route) {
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
        if (!this.#routeIs(route)) return { kind: "route" }; // changed while waiting for the lock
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
        if (!this.#routeIs(route)) return { kind: "route" }; // changed during the baseline read: no change
        // One pending ask per session: the newer one replaces it. If the new
        // state cannot be stored the transaction rolls back, restoring it.
        if (existing) delete items[existing];
        const id = this.newId();
        const t = this.now();
        items[id] = {
          session_id: sessionId,
          team_id: route.teamId,
          channel_id: route.channelId,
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

    if (decision.kind === "route") return textResult(ROUTE_CHANGED_ASK, true);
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
    if (decision.kind === "new" && !this.#routeIs(route)) {
      // The route changed right after the hold was stored. Withdraw it here
      // (onRouteChanged would cancel it anyway) and say so once.
      await this.pending
        .transact((items) => void (items[id] && !items[id].posting_at && delete items[id]))
        .catch(() => this.log("withdrawing held question failed"));
      this.#clearTimer(id);
      return textResult(ROUTE_CHANGED_ASK, true);
    }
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

    // Final synchronous check: the transaction above resolved a microtask ago,
    // and postQuestion posts to whatever route the adapter has right now.
    const pendingRoute = { teamId: rec.team_id, channelId: rec.channel_id };
    if (!this.#routeIs(pendingRoute) || this.#slackDown()) {
      const down = this.#routeIs(pendingRoute);
      await this.pending
        .transact((items) => {
          const cur = items[id];
          if (!cur || cur.posting_at !== rec.posting_at) return;
          if (down) delete cur.posting_at; // nothing was sent: keep holding for after reconnect
          else delete items[id];
        })
        .catch(() => this.log("settling held question failed"));
      if (!down) {
        await this.#notice(
          sessionId,
          `Question ${id} was not posted to Slack because the plugin's Slack route changed. Ask again if you still need an answer.`,
        );
      }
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
    const refused = await this.#sendToThread(sessionId, questionId, message, TOOL_REPLY);
    if (refused) return refused;
    return textResult(`Follow-up sent to the thread for ${questionId}.`);
  }

  /** ask with question_id: post into that exact existing thread, with reply's checks. */
  async #askFollowUp(sessionId, rawId, question) {
    const questionId = typeof rawId === "string" ? rawId.trim() : "";
    if (!questionId) {
      return textResult(
        "`question_id` was given but is empty, so this question was NOT sent. Pass the question_id of the " +
          "Slack conversation this follow-up belongs to, or omit question_id entirely for an independent question.",
        true,
      );
    }
    const refused = await this.#sendToThread(sessionId, questionId, question, TOOL_ASK);
    if (refused) return refused;
    return textResult(
      `Posted your follow-up question into the existing Slack thread for question_id=${questionId}.\n\n` +
        "This is asynchronous. END YOUR TURN now. When the human replies in that thread their message will be " +
        "delivered to this session.\n" +
        `Send every further answer or follow-up for this conversation with \`reply\` (or \`ask\`) and ` +
        `question_id=${questionId}.`,
    );
  }

  /**
   * Shared by reply and follow-up ask: validate ownership, route, DM user and
   * session, then post into the record's thread. Returns an error result, or
   * null once posted. Never targets any thread other than questionId's.
   */
  async #sendToThread(sessionId, questionId, message, name) {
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
    const threadRoute = { teamId: rec.team_id, channelId: rec.channel_id };
    const staleRoute = () =>
      textResult(
        `Question ${questionId} was posted in a channel the plugin is no longer configured for; cannot reply. ` +
          "Nothing was posted. Call `ask` without question_id to start a new thread in the current route, " +
          "or answer the user in your chat response.",
        true,
      );
    if (!this.#routeIs(threadRoute)) return staleRoute();
    if (rec.dm_user_id) {
      // A DM conversation: the bound user must still be allowed, the DM route
      // live and the session deliverable right now (all may have changed).
      if (this.channel.connected === false) return this.#downResult(name);
      const dmRefused = textResult(
        `The Slack direct-message conversation for ${questionId} is no longer allowed by the plugin settings; cannot reply.`,
        true,
      );
      const dmRoute = { teamId: rec.team_id, channelId: rec.channel_id, userId: rec.dm_user_id };
      if (!this.#dmOk(dmRoute)) return dmRefused;
      let sessions;
      try {
        sessions = await this.host.sessionsList();
      } catch {
        return textResult(`Could not verify this session for ${questionId}, so nothing was sent. Try again.`, true);
      }
      const s = (Array.isArray(sessions) ? sessions : []).find((x) => x && x.id === sessionId);
      if (!ChannelService.#isDeliverable(s, this.now())) {
        return textResult(
          `This session is not available (archived, snoozed or trashed), so nothing was sent for ${questionId}.`,
          true,
        );
      }
      if (!this.#dmOk(dmRoute)) return dmRefused; // route changed while listing
    }
    if (this.#slackDown()) return this.#downResult(name);
    // Recheck after every await above, with none between this and the post.
    if (!this.#routeIs(threadRoute)) return staleRoute();
    await this.channel.postReply({ channelId: rec.channel_id, threadRef: rec.thread_ref, text: message });
    return null;
  }

  #onHumanReply(event) {
    if (event && isDMChannel(event.channelId)) {
      this.#enqueueDM(event);
      return;
    }
    return this.#onChannelReply(event);
  }

  async #onChannelReply({ threadRef, userId, text, eventId, teamId, channelId }) {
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
      await this.#deliverQuestionReply(rec, userId, text);
    } catch {
      this.log("handling human reply failed");
    }
  }

  /** Deliver a human reply to an ordinary ask's thread (v0.1 behavior). */
  async #deliverQuestionReply(rec, userId, text) {
    const body =
      `[AoE Channels] A human (Slack user ${userId}) replied to your question ${rec.questionId}:\n\n` +
      `${text}\n\n` +
      `To answer their follow-up in the same Slack thread, call the \`reply\` tool with ` +
      `question_id="${rec.questionId}".`;
    try {
      await this.host.sessionMessageSend(rec.session_id, body);
    } catch (err) {
      const kind = err?.data?.kind;
      if (GONE_KINDS.has(kind)) {
        // The target session is gone: drop its correlations so we stop trying.
        await this.#forgetSession(rec.session_id);
      }
      this.log(`deliver to session failed (${kind ?? "error"})`);
    }
  }

  // ---- Direct messages (configured channel D...) ----
  //
  // Every trusted DM is handled serially from a bounded queue. Each event is
  // rechecked against the current route, durably marked seen before any
  // effect, then offered to the picker (top-level commands, menu replies).
  // Other thread replies go to the record bound to that thread: a DM
  // conversation (store.bindDM, has dm_user_id) or an ordinary ask. Nothing
  // is ever routed to a session other than the one the thread is bound to.

  #enqueueDM(e) {
    if (this.dmQueue.length >= DM_QUEUE_MAX) {
      this.log("direct-message queue full; event dropped");
      return;
    }
    this.dmQueue.push(e);
    if (!this.dmRunning) void this.#drainDM();
  }

  async #drainDM() {
    this.dmRunning = true;
    try {
      while (this.dmQueue.length > 0) {
        const e = this.dmQueue.shift();
        try {
          await this.#handleDM(e);
        } catch {
          this.log("handling direct message failed");
        }
      }
    } finally {
      this.dmRunning = false;
    }
  }

  #dmOk(e) {
    try {
      return this.channel.dmAllowed?.(e) === true;
    } catch {
      return false;
    }
  }

  /** Short status into the DM thread (or under the message); never throws. */
  async #dmFeedback(e, text, threadRef = e.threadRef || e.ts) {
    if (!this.#dmOk(e)) return;
    try {
      await this.channel.postDM({ teamId: e.teamId, channelId: e.channelId, userId: e.userId, text, threadRef });
    } catch {
      this.log("direct-message feedback failed");
    }
  }

  async #handleDM(e) {
    if (!e || typeof e.ts !== "string" || !e.ts) return;
    if (!this.#dmOk(e)) return;
    const key = e.eventId || `dm:${e.teamId}:${e.channelId}:${e.ts}`;
    let fresh;
    try {
      fresh = await this.store.markSeen(key);
    } catch {
      this.log("recording direct message failed; not handled");
      return;
    }
    if (!fresh) return; // a Socket Mode retry/redelivery
    if (!this.#dmOk(e)) return; // route changed during the write

    // A typed answer in a native card's thread never reaches the picker or a session.
    if (e.threadRef && this.nativeReplies) {
      try {
        if (await this.nativeReplies.handleThread(e)) return;
      } catch {
        this.log("native card reply failed");
        return;
      }
    }

    let handled;
    try {
      handled = await this.picker.handle(e);
    } catch {
      this.log("direct-message picker failed");
      await this.#dmFeedback(e, "AoE Channels could not process that message. Check the plugin worker log.");
      return;
    }
    if (handled || !e.threadRef) return;

    let rec;
    try {
      rec = await this.store.findByThreadRef(e.threadRef, { teamId: e.teamId, channelId: e.channelId });
    } catch {
      this.log("direct-message thread lookup failed");
      await this.#dmFeedback(e, "AoE Channels could not look up this thread right now. Nothing was delivered. Try again.");
      return;
    }
    if (!rec) {
      await this.#dmFeedback(
        e,
        "This thread is not linked to a session (the link may have expired). Nothing was delivered. " +
          "Send `sessions` as a new message to pick a session.",
      );
      return;
    }
    // Both DM conversations (dm_user_id) and ordinary asks posted in this DM.
    await this.#deliverDM(e, rec);
  }

  async #deliverDM(e, rec) {
    const qid = rec.questionId;
    if (rec.dm_user_id && rec.dm_user_id !== e.userId) {
      await this.#dmFeedback(e, "This conversation belongs to another Slack user. Nothing was delivered.");
      return;
    }
    let sessions;
    try {
      sessions = await this.host.sessionsList();
    } catch {
      this.log("direct message not delivered: sessions.list failed");
      await this.#dmFeedback(e, "AoE Channels could not check the session right now. Nothing was delivered. Try again.");
      return;
    }
    const s = sessions.find((x) => x && x.id === rec.session_id);
    if (!ChannelService.#isDeliverable(s, this.now())) {
      await this.#dmFeedback(
        e,
        "The session for this thread is no longer available (missing, archived, snoozed or trashed). " +
          "Nothing was delivered. Send `sessions` as a new message to pick another.",
      );
      return;
    }
    if (!this.#dmOk(e)) return; // route changed while listing: no effects
    if (!(await this.#dmLinkHolds(e, rec))) return;
    const label = this.#labelFrom(sessions, rec.session_id);
    const intro = rec.dm_user_id
      ? `[AoE Channels] Slack user ${e.userId} sent you a direct message (conversation question_id=${qid}):`
      : `[AoE Channels] Slack user ${e.userId} replied in the direct-message thread of your question ${qid}:`;
    let body =
      `${intro}\n\n` +
      `${e.text}\n\n` +
      `ANSWER USING the \`reply\` tool of the AoE Channels MCP server (channels) with question_id="${qid}". ` +
      "Send every answer and every follow-up for this user through `reply` with that same question_id, or, " +
      `for a follow-up question, \`ask\` with question_id="${qid}", so it appears in the SAME Slack thread. ` +
      "Your normal chat output is not sent to Slack, and `ask` without question_id would start a different thread.";

    // Fallback for an already-running session that lacks the MCP reply tool:
    // a one-use local command, issued before sending and cancelled on failure.
    let fallback = null;
    if (this.dmReturn && this.replyToolAvailable && !this.#hasReplyTool(s)) {
      try {
        fallback = await this.dmReturn.issue(rec.session_id, qid);
      } catch {
        fallback = null;
      }
      if (!fallback || typeof fallback.hint !== "string" || !fallback.hint) {
        this.#cancelFallback(fallback);
        fallback = null;
      }
      if (!this.#dmOk(e) || !(await this.#dmLinkHolds(e, rec))) {
        this.#cancelFallback(fallback); // route or link changed while issuing: no effects
        return;
      }
      if (fallback) {
        body +=
          "\n\nONLY IF the `reply` tool is not available to you, and you have not already answered this " +
          `message, send your answer once with this local command instead:\n${fallback.hint}`;
      }
    }
    let res;
    try {
      res = await this.host.sessionMessageSend(rec.session_id, body);
    } catch (err) {
      this.#cancelFallback(fallback);
      const kind = err?.data?.kind;
      if (GONE_KINDS.has(kind)) await this.#forgetSession(rec.session_id).catch(() => {});
      this.log(`deliver direct message failed (${kind ?? "error"})`);
      await this.#dmFeedback(
        e,
        `Could not deliver to ${label.title} (${label.shortId})${GONE_KINDS.has(kind) ? ": the session is gone" : ""}. ` +
          "Nothing was sent to any other session.",
      );
      return;
    }
    const disposition = String(res?.disposition ?? "").toLowerCase();
    const who = `${label.title} (${label.shortId})`;
    let receipt;
    if (disposition.includes("queue")) receipt = `Queued for ${who}; the agent gets it after its current turn.`;
    else if (/sent|deliver|accept/.test(disposition)) receipt = `Delivered to ${who}.`;
    else receipt = `Handed to AoE for ${who}.`;
    if (res?.revived === true) receipt += " The session was resumed to receive it.";
    await this.#dmFeedback(e, receipt, rec.thread_ref || e.threadRef);
  }

  /**
   * After an await in #deliverDM: the event's route is still the configured
   * DM route, `rec` is bound to that route, and the thread is still linked to
   * the same question and session (a lifecycle event may have dropped it).
   * On a dropped link the user is told nothing was delivered. Ends with a
   * synchronous route check, so a caller can act with no await in between.
   */
  async #dmLinkHolds(e, rec) {
    const sameRoute = () =>
      this.#dmOk(e) && this.#routeIs({ teamId: rec.team_id, channelId: rec.channel_id }) &&
      rec.team_id === e.teamId && rec.channel_id === e.channelId;
    if (!sameRoute()) return false;
    let cur;
    try {
      cur = await this.store.findByThreadRef(e.threadRef, { teamId: e.teamId, channelId: e.channelId });
    } catch {
      cur = undefined;
    }
    if (cur === undefined) {
      this.log("direct-message thread recheck failed");
      await this.#dmFeedback(e, "AoE Channels could not look up this thread right now. Nothing was delivered. Try again.");
      return false;
    }
    if (!cur || cur.questionId !== rec.questionId || cur.session_id !== rec.session_id) {
      await this.#dmFeedback(
        e,
        "This thread is no longer linked to a session (the session was archived, trashed or deleted, or the link " +
          "expired). Nothing was delivered. Send `sessions` as a new message to pick a session.",
      );
      return false;
    }
    return sameRoute();
  }

  /** Live (see #isLive) and not snoozed: a DM may be delivered to it. */
  static #isDeliverable(s, nowMs) {
    if (!ChannelService.#isLive(s)) return false;
    if (s.snoozed === true || s.is_snoozed === true || s.snoozed_at) return false;
    if (String(s.status ?? s.state ?? "").toLowerCase() === "snoozed") return false;
    if (s.snoozed_until) {
      const n = typeof s.snoozed_until === "number" ? s.snoozed_until : Date.parse(String(s.snoozed_until));
      if (!Number.isFinite(n) || n > nowMs) return false; // unknown format fails closed
    }
    return true;
  }

  /** React to host session lifecycle events (needs session.read). */
  async onLifecycle(params) {
    const kind = params?.kind;
    const sessionId = params?.session_id;
    if (!sessionId) return;
    if (kind === "deleted" || kind === "trashed" || kind === "archived") {
      await this.#forgetSession(sessionId);
    }
  }

  /** Drop a session's correlations and held questions; held ones go even if the first fails. */
  async #forgetSession(sessionId) {
    try {
      await this.store.dropSession(sessionId);
    } finally {
      await this.#dropPendingForSession(sessionId);
    }
  }

  /** Whether the session can call the MCP reply tool; unknown counts as yes (no fallback). */
  #hasReplyTool(session) {
    try {
      return this.replyToolAvailable(session) !== false;
    } catch {
      return true;
    }
  }

  #cancelFallback(fallback) {
    try {
      fallback?.cancel?.();
    } catch {
      this.log("cancelling reply fallback failed");
    }
  }
}
