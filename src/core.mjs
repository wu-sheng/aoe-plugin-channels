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

export class ChannelService {
  /**
   * @param {object} opts
   * @param {import("./host.mjs").Host} opts.host
   * @param {import("./store.mjs").CorrelationStore} opts.store
   * @param {object} opts.channel adapter implementing the Channel interface
   * @param {object} opts.config { questionTtlMinutes, maxActiveQuestions }
   * @param {(msg: string) => void} [opts.log]
   * @param {() => string} opts.newId question-id generator
   */
  constructor({ host, store, channel, config, log = () => {}, newId }) {
    this.host = host;
    this.store = store;
    this.channel = channel;
    this.config = config;
    this.log = log;
    this.newId = newId;
    channel.onHumanReply((reply) => this.#onHumanReply(reply));
  }

  tools() {
    return [
      {
        name: TOOL_ASK,
        description:
          "Ask a human a question in the configured team channel and get their answer back in this session. " +
          "Asynchronous: it returns a question_id immediately and you should END YOUR TURN. " +
          "When a human replies, their message is delivered to this session as a new message. " +
          "Use this only when you genuinely need a human decision, approval, or information you cannot obtain yourself.",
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
    ];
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
    try {
      if (name === TOOL_ASK) return await this.#ask(sessionId, args);
      if (name === TOOL_REPLY) return await this.#reply(sessionId, args);
      return textResult(`Unknown tool ${name}.`, true);
    } catch (err) {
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

    const questionId = this.newId();
    const sessionLabel = await this.#sessionLabel(sessionId);
    // Stamp the record with the route it was posted in, so a later config
    // change cannot route a reply into or out of this thread.
    const teamId = this.channel.teamId;
    const channelId = this.channel.channelId;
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
    return textResult(
      `Posted your question to ${this.channel.describe()} (question_id=${questionId}).\n\n` +
        "This is asynchronous. END YOUR TURN now. When a human replies in that thread their " +
        "message will be delivered to this session, and you can continue then.\n" +
        `To send a follow-up into the same thread later, call \`reply\` with question_id=${questionId}.`,
    );
  }

  async #reply(sessionId, args) {
    const questionId = typeof args.question_id === "string" ? args.question_id.trim() : "";
    const message = typeof args.message === "string" ? args.message.trim() : "";
    if (!questionId) return textResult("`question_id` is required.", true);
    if (!message) return textResult("`message` is required and must be non-empty.", true);

    const rec = await this.store.getQuestion(questionId);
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
    }
  }
}
