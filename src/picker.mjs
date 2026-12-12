// Slack DM session picker. Top-level DMs are commands (never forwarded to an
// agent): list/search sessions, page through results, and pick one. Picking
// posts a new dedicated top-level root for that session and binds it with
// service.store.bindDM, so the user's replies in that thread reach the session
// through the core. Every other thread reply is left to the core.
//
// Deliberately does not import ./core.mjs (avoids an import cycle).

const PAGE_SIZE = 10;
const SNAPSHOT_TTL_MS = 15 * 60 * 1000;
const MAX_SNAPSHOT_USERS = 200; // latest snapshot per team/channel/user
const MAX_MENU_ROOTS = 1000; // list-message threadRef -> snapshot
const MAX_ITEMS = 500; // sessions kept per snapshot
const MAX_INPUT_CHARS = 500; // command text parsed
const MAX_QUERY_CHARS = 100;
const MAX_TITLE_CHARS = 80;
const MAX_OUTPUT_CHARS = 3500;

const MIN_SHORT_ID = 5; // longer than any pick number, so `open 1234x` is never a number

// AoE session statuses (Status::wire_str), keyed by lowercase spelling.
const STATUSES = new Map(
  ["Running", "Waiting", "Idle", "Unknown", "Stopped", "Error", "Starting", "Deleting", "Creating"]
    .map((x) => [x.toLowerCase(), x]),
);
// Sessions that are working or about to: shown by `sessions`. Everything else,
// including unrecognized statuses, appears only in `all` and `search`.
const ACTIVE_STATUSES = new Set(["Running", "Waiting", "Starting", "Creating"]);
const HIDDEN_STATES = ["archived", "trashed", "deleted", "snoozed"];

const LIST_HINT = "Send `sessions`, `all` or `search <text>` to see sessions.";

const USAGE =
  "Pick a session to talk to:\n" +
  "• `sessions`: active sessions\n" +
  "• `all`: every session, including idle and stopped ones\n" +
  "• `search <text>`: find a session by title, agent or ID\n" +
  "• `next` or `prev`: more results from your last list\n" +
  "• `3` or `open 3`: pick result 3 from your last list\n" +
  "• `open <title or ID>`: pick a session directly\n" +
  "Each pick opens a new thread. Reply in that thread to talk to the session. " +
  "Messages sent here outside a thread are read as commands. To start a new topic, pick the session again.";

/**
 * Shortest prefix (>= MIN_SHORT_ID chars) of `id` that no other id shares;
 * full id if none. Same rule as core's shortestUniqueId, with a longer minimum.
 */
function shortestUniqueId(id, allIds) {
  const others = allIds.filter((x) => x && x !== id);
  for (let len = MIN_SHORT_ID; len < id.length; len++) {
    const prefix = id.slice(0, len);
    if (!others.some((o) => o.startsWith(prefix))) return prefix;
  }
  return id;
}

function clean(value, max) {
  // Strip control characters/newlines so one session is one line.
  const s = String(value ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** AoE status in its display spelling; anything unrecognized is "Unknown". */
function statusOf(s) {
  const raw = s?.status ?? s?.state;
  return (typeof raw === "string" && STATUSES.get(raw.trim().toLowerCase())) || "Unknown";
}

function isLiveSession(s) {
  if (!s || typeof s !== "object" || typeof s.id !== "string" || !s.id) return false;
  for (const k of HIDDEN_STATES) {
    if (s[k] === true || s[`is_${k}`] === true || s[`${k}_at`]) return false;
  }
  const raw = String(s.status ?? s.state ?? "").trim().toLowerCase();
  // A session being deleted can no longer take messages.
  return !HIDDEN_STATES.includes(raw) && statusOf(s) !== "Deleting";
}

function isActive(s) {
  return ACTIVE_STATUSES.has(statusOf(s));
}

/** Parse a DM into a command. Returns { cmd, arg? }. */
function parse(raw) {
  let t = String(raw ?? "").slice(0, MAX_INPUT_CHARS).trim();
  t = t.replace(/^[`*_~"']+|[`*_~"']+$/g, "").trim();
  const lower = t.toLowerCase().replace(/[.!?]+$/, "").trim();
  if (!lower) return { cmd: "help" };

  let m;
  // Up to 3 digits covers MAX_ITEMS; longer digit runs are ID prefixes.
  const pickNum = /^#?(\d{1,3})$/;
  if ((m = pickNum.exec(lower))) return { cmd: "pick", n: Number(m[1]) };
  if ((m = /^(?:open|pick|select|use|choose)\s+(.+)$/.exec(lower)) && (m = pickNum.exec(m[1].trim()))) {
    return { cmd: "pick", n: Number(m[1]) };
  }
  if ((m = /^(?:open|pick|select|use|choose)\s+(.+)$/i.exec(t.replace(/[.!?]+$/, "")))) {
    return { cmd: "open", arg: m[1].trim().slice(0, MAX_QUERY_CHARS) };
  }
  if (/^(?:next|more|n|next page|>)$/.test(lower)) return { cmd: "next" };
  if (/^(?:prev|previous|back|p|prev page|previous page|<)$/.test(lower)) return { cmd: "prev" };
  if ((m = /^(?:search|find)\s+(.+)$/i.exec(t))) {
    return { cmd: "search", arg: m[1].replace(/[?]+$/, "").trim().slice(0, MAX_QUERY_CHARS) };
  }
  if (/^(?:help|usage|\?|commands)$/.test(lower)) return { cmd: "help" };

  const words = new Set(lower.split(/[^a-z0-9]+/).filter(Boolean));
  const mentionsSessions = words.has("sessions") || words.has("session") || words.has("agents");
  if (lower === "all" || (words.has("all") && (mentionsSessions || words.has("list") || words.has("show")))) {
    return { cmd: "all" };
  }
  if (["sessions", "list", "active", "ls", "status"].includes(lower)) return { cmd: "active" };
  const asks = ["list", "show", "what", "which", "active", "running", "see", "display"].some((w) => words.has(w));
  if (mentionsSessions && asks) return { cmd: "active" };
  return { cmd: "help" };
}

export class Picker {
  /** @param {object} service ChannelService (host, store, channel, newId, log, now) */
  constructor(service) {
    this.service = service;
    this.snapshots = new Map(); // userKey -> snapshot (latest)
    this.menuRoots = new Map(); // `${teamId}|${channelId}|${threadRef}` -> snapshot
  }

  #now() {
    return typeof this.service.now === "function" ? this.service.now() : Date.now();
  }

  #log(msg) {
    try {
      this.service.log?.(`picker: ${msg}`);
    } catch {
      /* ignore */
    }
  }

  #userKey(e) {
    return `${e.teamId}|${e.channelId}|${e.userId}`;
  }

  #rootKey(teamId, channelId, threadRef) {
    return `${teamId}|${channelId}|${threadRef}`;
  }

  #prune() {
    const now = this.#now();
    for (const [k, s] of this.snapshots) if (s.expiresAt <= now) this.snapshots.delete(k);
    for (const [k, s] of this.menuRoots) if (s.expiresAt <= now) this.menuRoots.delete(k);
    while (this.snapshots.size > MAX_SNAPSHOT_USERS) this.snapshots.delete(this.snapshots.keys().next().value);
    while (this.menuRoots.size > MAX_MENU_ROOTS) this.menuRoots.delete(this.menuRoots.keys().next().value);
  }

  /**
   * @param {{teamId,channelId,userId,text,ts,threadRef,eventId}} e trusted, deduped DM
   * @returns {Promise<boolean>} true if handled; false lets the core handle a thread reply
   */
  async handle(e) {
    if (!e || typeof e !== "object") return false;
    this.#prune();

    let snapshotFromThread = null;
    if (e.threadRef) {
      const snap = this.menuRoots.get(this.#rootKey(e.teamId, e.channelId, e.threadRef));
      // Only a reply under one of our list messages, from the same user, is ours.
      if (!snap || snap.userKey !== this.#userKey(e)) return false;
      snapshotFromThread = snap;
    }

    try {
      await this.#dispatch(e, snapshotFromThread);
    } catch {
      this.#log("command failed");
      await this.#send(e, "Sorry, something went wrong. Please try again, or send `help`.");
    }
    return true;
  }

  async #dispatch(e, threadSnap) {
    const c = parse(e.text);
    switch (c.cmd) {
      case "active":
        return this.#list(e, "active", "Active sessions", (s) => isActive(s));
      case "all":
        return this.#list(e, "all", "All sessions", () => true);
      case "search": {
        const q = c.arg.toLowerCase();
        if (!q) return this.#send(e, USAGE);
        return this.#list(e, "search", `Sessions matching "${clean(c.arg, 40)}"`, (s) =>
          String(s.title ?? "").toLowerCase().includes(q) ||
          String(s.tool ?? "").toLowerCase().includes(q) ||
          s.id.toLowerCase().startsWith(q),
        );
      }
      case "next":
      case "prev":
        return this.#page(e, threadSnap, c.cmd === "next" ? 1 : -1);
      case "pick":
        return this.#pickNumber(e, threadSnap, c.n);
      case "open":
        return this.#openTarget(e, c.arg);
      default:
        return this.#send(e, USAGE);
    }
  }

  async #liveSessions() {
    const list = await this.service.host.sessionsList();
    return (Array.isArray(list) ? list : []).filter(isLiveSession);
  }

  #toItems(sessions, allLive) {
    const ids = allLive.map((s) => s.id);
    return sessions.slice(0, MAX_ITEMS).map((s) => ({
      id: s.id,
      title: clean(s.title, MAX_TITLE_CHARS) || "(untitled)",
      tool: clean(s.tool, 30) || "agent",
      status: statusOf(s),
      shortId: shortestUniqueId(s.id, ids),
    }));
  }

  async #list(e, kind, heading, predicate) {
    // Any new list request retires the previous one, so a bare number can
    // never pick from a list the user has moved on from.
    this.snapshots.delete(this.#userKey(e));
    const live = await this.#liveSessions();
    const matched = live.filter(predicate);
    const snap = {
      userKey: this.#userKey(e),
      teamId: e.teamId,
      channelId: e.channelId,
      heading,
      kind,
      total: matched.length,
      items: this.#toItems(matched, live),
      page: 0,
      expiresAt: this.#now() + SNAPSHOT_TTL_MS,
    };
    if (snap.items.length === 0) {
      const text =
        kind === "active" ? "No active sessions right now. Send `all` to include idle and stopped ones." :
        kind === "all" ? "No sessions found." :
        `${heading}: none found. Send \`all\` to see every session.`;
      return this.#send(e, text);
    }
    return this.#postPage(e, snap);
  }

  #latest(e) {
    const snap = this.snapshots.get(this.#userKey(e));
    return snap && snap.expiresAt > this.#now() ? snap : null;
  }

  async #page(e, threadSnap, delta) {
    const snap = threadSnap ?? this.#latest(e);
    if (!snap || snap.expiresAt <= this.#now()) return this.#send(e, `There's no recent list. ${LIST_HINT}`);
    const pages = Math.ceil(snap.items.length / PAGE_SIZE);
    const next = snap.page + delta;
    if (next < 0 || next >= pages) {
      return this.#send(e, delta > 0 ? "There are no more results." : "This is already the first page.");
    }
    // Post a copy: the list message being paged keeps its own page, and the
    // same items and short IDs carry over unchanged.
    return this.#postPage(e, { ...snap, page: next });
  }

  async #postPage(e, snap) {
    const start = snap.page * PAGE_SIZE;
    const rows = snap.items.slice(start, start + PAGE_SIZE);
    const end = start + rows.length;
    const range = snap.total === 1 ? "1" : `${start + 1}-${end} of ${snap.total}`;
    const lines = [`${snap.heading} (${range}):`];
    rows.forEach((it, i) => {
      lines.push(`${start + i + 1}. ${it.title} · ${it.tool} · ${it.status} · ${it.shortId}`);
    });
    const nav = [];
    if (end < snap.items.length) nav.push("`next` for more");
    if (snap.page > 0) nav.push("`prev` to go back");
    let footer = `Send a number to pick a session and open a new thread with it.${nav.length ? ` ${nav.join(", ")}.` : ""}`;
    if (snap.items.length < snap.total) footer += ` Only the first ${snap.items.length} are listed. Use \`search\` to narrow it down.`;
    lines.push(footer);
    const posted = await this.#send(e, lines.join("\n"));
    const key = snap.userKey;
    if (!posted?.threadRef) {
      // The user never saw this list, so bare numbers must not pick from it
      // or from an older one.
      this.snapshots.delete(key);
      return;
    }
    snap.expiresAt = this.#now() + SNAPSHOT_TTL_MS;
    this.menuRoots.set(this.#rootKey(snap.teamId, snap.channelId, posted.threadRef), snap);
    this.snapshots.delete(key);
    this.snapshots.set(key, snap);
    this.#prune();
  }

  async #pickNumber(e, threadSnap, n) {
    const snap = threadSnap ?? this.#latest(e);
    if (!snap || snap.expiresAt <= this.#now()) {
      return this.#send(e, `There's no recent list to pick from. ${LIST_HINT}`);
    }
    const item = Number.isInteger(n) && n >= 1 ? snap.items[n - 1] : undefined;
    if (!item) {
      const range = snap.items.length === 1 ? "1" : `a number from 1 to ${snap.items.length}`;
      return this.#send(e, `There's no result ${n} in your last list. Send ${range}.`);
    }
    return this.#bindSession(e, item.id);
  }

  async #openTarget(e, target) {
    const q = String(target ?? "").trim();
    if (!q) return this.#send(e, USAGE);
    const ql = q.toLowerCase();
    const live = await this.#liveSessions();

    const exactId = live.filter((s) => s.id === q);
    if (exactId.length === 1) return this.#bindSession(e, exactId[0].id);

    const byIdPrefix = live.filter((s) => s.id.toLowerCase().startsWith(ql));
    const byTitle = live.filter((s) => clean(s.title, 1000).toLowerCase() === ql);
    let candidates = [...new Map([...byIdPrefix, ...byTitle].map((s) => [s.id, s])).values()];
    if (candidates.length === 0) {
      candidates = live.filter((s) => clean(s.title, 1000).toLowerCase().includes(ql));
    }
    if (candidates.length === 1) return this.#bindSession(e, candidates[0].id);
    if (candidates.length === 0) {
      return this.#send(e, `No session matches "${clean(q, 40)}". Send \`all\` to see every session.`);
    }
    // Ambiguous: never guess. Show the candidates as a fresh list.
    const ids = new Set(candidates.map((s) => s.id));
    return this.#list(e, "search", `Several sessions match "${clean(q, 40)}"`, (s) => ids.has(s.id));
  }

  /** Revalidate by exact full ID, post a dedicated root, and bind it. */
  async #bindSession(e, sessionId) {
    const live = await this.#liveSessions();
    const s = live.find((x) => x.id === sessionId);
    if (!s) {
      return this.#send(e, `That session is no longer available. ${LIST_HINT}`);
    }
    const [item] = this.#toItems([s], live);

    if (!(await this.#allowed(e))) return;
    // Every pick, even of the same session, gets its own new thread.
    const rootText =
      `New thread with ${item.title} · ${item.tool} · ${item.status} · ${item.shortId}\n` +
      "Reply in this thread to talk to this session. To start a new topic, pick the session again.";
    let posted;
    try {
      posted = await this.service.channel.postDM({
        teamId: e.teamId, channelId: e.channelId, userId: e.userId, text: rootText,
      });
    } catch {
      this.#log("could not post a session thread");
      return this.#send(e, "Couldn't open a thread for that session. Please try again.");
    }
    const threadRef = posted?.threadRef;
    if (!threadRef) {
      this.#log("session thread post returned no thread");
      return this.#send(e, "Couldn't open a thread for that session. Please try again.");
    }

    // Route may have changed during the awaits; never bind under a stale route.
    if (!(await this.#allowed(e))) return;
    let ok;
    try {
      ok = await this.service.store.bindDM({
        questionId: this.service.newId(),
        sessionId: s.id,
        teamId: e.teamId,
        channelId: e.channelId,
        userId: e.userId,
        threadRef,
      });
    } catch {
      this.#log("could not link a session thread");
      ok = false;
    }
    if (ok === false) {
      return this.#send(
        e,
        `Couldn't connect the new thread to ${item.title}, so replies there won't reach it. Send \`open ${item.shortId}\` to try again.`,
      );
    }
    this.#log("linked a new session thread");
  }

  async #allowed(e) {
    try {
      const ok = await this.service.channel.dmAllowed(e);
      if (!ok) this.#log("direct message route not allowed; skipping");
      return Boolean(ok);
    } catch {
      this.#log("direct message route check failed");
      return false;
    }
  }

  /** Post a top-level DM after validating the route. Returns the post result or null. */
  async #send(e, text) {
    if (!(await this.#allowed(e))) return null;
    let body = String(text ?? "");
    if (body.length > MAX_OUTPUT_CHARS) body = `${body.slice(0, MAX_OUTPUT_CHARS - 1)}…`;
    try {
      return await this.service.channel.postDM({
        teamId: e.teamId, channelId: e.channelId, userId: e.userId, text: body,
      });
    } catch {
      this.#log("could not post a direct message");
      return null;
    }
  }
}
