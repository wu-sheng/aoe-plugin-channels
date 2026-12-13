// Worker assembly: wire the stdio JSON-RPC peer to the MCP-serve methods, the
// lifecycle notifications, the correlation store, the core service and the
// Slack adapter. Exported as a function so tests can drive it with injected
// streams, env, fetch and WebSocket.

import { Peer } from "./rpc.mjs";
import { Host } from "./host.mjs";
import { CorrelationStore, PendingStore, newQuestionId } from "./store.mjs";
import { DashboardEvents, eventsDbPath } from "./dashboard.mjs";
import { ChannelService } from "./core.mjs";
import { Adaptive } from "./adaptive.mjs";
import { NativeReplies } from "./native-replies.mjs";
import { Transfers } from "./transfers.mjs";
import { SlackAdapter } from "./slack/adapter.mjs";
import { loadConfig } from "./config.mjs";
import { SlackStatus } from "./status.mjs";
import { createConnector, NATIVE_AGENTS } from "../connector.mjs";

// The MCP server name agents see; channel-agnostic on purpose.
export const SERVER_NAME = "channels";

export function startWorker({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  fetchImpl = fetch,
  wsFactory,
  now = Date.now,
  timers = { setTimeout, clearTimeout },
  DatabaseSync, // test hook; node:sqlite is loaded lazily otherwise
  loadCredentials,
  presencePath, // desktop state file; ~/.local/state/remote-dev-desktop/channels.json otherwise
  readNative, // test hook; ./native.mjs is loaded lazily otherwise
  nativeModules, // test hook: { api, card }; ./native-api.mjs and ./slack/native-card.mjs otherwise
  // Slack status file for the desktop. Off unless given: only the production
  // entrypoint passes the real path, tests pass a temporary one.
  statusPath,
  statusOptions = {}, // test hook: pid, isAlive, refreshMs, timers
  // One-use local reply command for live sessions without the MCP reply tool.
  // Production only by default, so unit tests never hold its listeners.
  dmReturnEnabled = Boolean(statusPath),
  // Remote Dev Desktop file request events: () => Promise<events|null>. Off
  // unless given: only the production entrypoint passes the real socket reader.
  transferEvents,
  log = (msg) => process.stderr.write(`[aoe-channels] ${msg}\n`),
} = {}) {
  const peer = new Peer({ input, output, log });
  const host = new Host(peer);
  const store = new CorrelationStore(host, now);
  const pending = new PendingStore(host);
  const dashboard = new DashboardEvents({ path: eventsDbPath(env), DatabaseSync });

  let adapter = null;
  let service = null;
  let adaptive = null;
  let transfers = null;
  let started = false;
  // Identity (team + both tokens) the running connection verified against.
  // Held only in memory for comparison; never logged.
  let verified = null;
  const status = statusPath ? new SlackStatus({
        path: statusPath,
        now,
        timers,
        log,
        // Read at every connected write (and 10 s refresh); null when adaptive is off.
        auto: () => adaptive?.statusSnapshot() ?? null,
        ...statusOptions,
      }) : null;
  let stopping = false;
  let dmReturn = null;
  // Sessions observed listing or calling our MCP tools in this worker, keyed by
  // the session_id AoE (or the connector's binding) supplied. Agent type or a
  // rewrite alone is no evidence: a Claude session started before installation,
  // or an agent that ignored the connector, has no reply tool. Bounded, oldest
  // evicted first; sessions without evidence get the one-use fallback.
  const MAX_TOOL_SESSIONS = 512;
  const toolSessions = new Set();
  const noteToolSession = (id) => {
    if (typeof id !== "string" || !id || stopping) return;
    toolSessions.delete(id); // refresh recency
    toolSessions.add(id);
    while (toolSessions.size > MAX_TOOL_SESSIONS) toolSessions.delete(toolSessions.values().next().value);
  };
  const replyToolAvailable = (s) => !!s && typeof s.id === "string" && toolSessions.has(s.id);
  // Loaded lazily (and only when enabled) so the module is optional on disk.
  const loadDMReturn = async () => {
    if (!dmReturnEnabled || stopping) return null;
    try {
      const { DMReturn } = await import("./dm-return.mjs");
      // The callback goes through the ordinary reply tool: same identity,
      // ownership, route and session checks as an MCP call.
      const instance = new DMReturn({
        send: async ({ sessionId, questionId, message }) => {
          if (!service || typeof sessionId !== "string" || !sessionId) return false;
          const res = await service.callTool({
            sessionId,
            name: "reply",
            args: { question_id: questionId, message },
          });
          return !!res && res.isError !== true;
        },
      });
      if (stopping) {
        await instance.close?.();
        return null;
      }
      return instance;
    } catch {
      log("reply fallback unavailable");
      return null;
    }
  };
  // Connected means: configured, auth verified, a live Socket Mode hello, and
  // adaptive delivery enabled. Recomputed on every connection or config change.
  const publishStatus = () => {
    if (!status || stopping) return;
    status.set(!!adapter && adapter.isConfigured() && adapter.connected && !!adaptive?.enabled());
  };
  const sameIdentity = (a, b) =>
    !!a && !!b && a.teamId === b.teamId && a.botToken === b.botToken && a.appToken === b.appToken;

  const reconcile = async () => {
    const cfg = await loadConfig(host, { env, loadCredentials, log });
    if (!adapter) {
      adapter = new SlackAdapter({
        botToken: cfg.botToken,
        appToken: cfg.appToken,
        teamId: cfg.teamId,
        channelId: cfg.channelId,
        allowedUserIds: cfg.allowedUserIds,
        fetchImpl,
        wsFactory,
        log,
      });
      adapter.onConnectionChange(publishStatus);
      service = new ChannelService({
        host,
        store,
        channel: adapter,
        config: {
          questionTtlMinutes: cfg.questionTtlMinutes,
          maxActiveQuestions: cfg.maxActiveQuestions,
          dashboardWaitSeconds: cfg.dashboardWaitSeconds,
          dashboardActivityWindowSeconds: cfg.dashboardActivityWindowSeconds,
          slackActivityWindowSeconds: cfg.slackActivityWindowSeconds,
          blockingQuestionTimeoutSeconds: cfg.blockingQuestionTimeoutSeconds,
          dashboardUrl: cfg.dashboardUrl,
          sessionSearchAgent: cfg.sessionSearchAgent ?? "",
          nativeReplies: cfg.nativeReplies === true,
          nativeRepliesPort: cfg.nativeRepliesPort,
        },
        log,
        newId: newQuestionId,
        pending,
        dashboard,
        now,
        timers,
      });
      adaptive = new Adaptive({
        host,
        channel: adapter,
        service,
        dashboard,
        now,
        timers,
        log,
        statePath: presencePath,
        readNative,
      });
      const cards = new NativeReplies({ host, channel: adapter, service, dashboard, now, log, modules: nativeModules });
      service.nativeReplies = cards;
      if (typeof transferEvents === "function" && !stopping) {
        transfers = new Transfers({ host, channel: adapter, service, readEvents: transferEvents, now, timers, log });
        transfers.start();
      }
      adapter.onNativeAction?.((e) => {
        if (!stopping) void cards.handleAction(e).catch(() => log("native card action failed"));
      });
      dmReturn = await loadDMReturn();
      service.dmReturn = dmReturn;
      service.replyToolAvailable = dmReturn ? replyToolAvailable : null;
    } else {
      // Routing can change without a restart; tokens come from the credentials
      // file. If the team or either token changed, drop the old connection (and
      // its auth verification) before swapping credentials in, so nothing is
      // ever posted with unverified credentials.
      if (started && !sameIdentity(verified, cfg)) {
        adapter.stop();
        started = false;
        verified = null;
      }
      adapter.botToken = cfg.botToken;
      adapter.appToken = cfg.appToken;
      adapter.teamId = cfg.teamId;
      adapter.channelId = cfg.channelId;
      adapter.allowedUsers = new Set(cfg.allowedUserIds);
      service.config.questionTtlMinutes = cfg.questionTtlMinutes;
      service.config.maxActiveQuestions = cfg.maxActiveQuestions;
      service.config.dashboardWaitSeconds = cfg.dashboardWaitSeconds;
      service.config.dashboardActivityWindowSeconds = cfg.dashboardActivityWindowSeconds;
      service.config.slackActivityWindowSeconds = cfg.slackActivityWindowSeconds;
      service.config.blockingQuestionTimeoutSeconds = cfg.blockingQuestionTimeoutSeconds;
      service.config.dashboardUrl = cfg.dashboardUrl;
      service.config.sessionSearchAgent = cfg.sessionSearchAgent ?? "";
      service.config.nativeReplies = cfg.nativeReplies === true;
      service.config.nativeRepliesPort = cfg.nativeRepliesPort;
    }
    // Reconcile the connection with the resolved configuration. Re-verify (and
    // reconnect) when the workspace or tokens change, so posting is only ever
    // allowed against confirmed credentials.
    const want = adapter.isConfigured();
    if (want && !started) {
      const identity = { teamId: cfg.teamId, botToken: cfg.botToken, appToken: cfg.appToken };
      started = (await adapter.start()) || false;
      verified = started ? identity : null;
    } else if (!want && started) {
      adapter.stop();
      started = false;
      verified = null;
    }
    adaptive.sync();
    publishStatus();
  };

  // Serialize reloads: each applyConfig waits for the previous one to settle,
  // so concurrent settings changes cannot interleave stop/start or credentials.
  let chain = Promise.resolve();
  const applyConfig = () => {
    const run = chain.then(reconcile);
    chain = run.catch(() => {});
    return run;
  };

  const ready = applyConfig().catch((err) => {
    log(`startup failed: ${err}`);
  });
  // Re-arm dashboard-first holds persisted by a previous run (once, after the
  // first config load so the route and Slack verification are known).
  const resumed = ready.then(() => service?.resumePending()).catch(() => log("resuming held questions failed"));

  // Shared MCP dispatch: the same code path answers the native mcp.serve
  // requests (Claude) and the stdio connector (every other structured agent).
  const dispatchMcp = async (method, params) => {
    await ready;
    if (!service) {
      return method === "mcp.tools.list"
        ? { tools: [] }
        : { content: [{ type: "text", text: "Worker not ready." }], isError: true };
    }
    if (method === "mcp.tools.list") {
      noteToolSession(params?.session_id);
      return service.listTools();
    }
    if (method === "mcp.tools.call") {
      noteToolSession(params?.session_id);
      return service.callTool({
        sessionId: params.session_id ?? null,
        name: params.name,
        args: params.arguments,
      });
    }
    throw new Error(`unknown mcp method ${method}`);
  };

  // The connector injects a stdio MCP server for non-Claude agents via the
  // mcp.rewrite hook. It never takes a session id from the peer or arguments;
  // session_id comes from the host's rewrite request that bound the socket.
  const connector = createConnector({ dispatch: dispatchMcp, server: SERVER_NAME });

  // ---- MCP serve: offer our server and its tools to Claude sessions. ----
  // Non-Claude agents are served by the connector (mcp.rewrite) instead, so we
  // do NOT offer the server to them here: that would make AoE mint and then
  // drop a credential and raise a per-launch "skipped" notification.

  peer.onRequest("mcp.session.servers", async (params) => {
    await ready;
    if (!adapter?.isConfigured()) return [];
    const agent = String(params?.agent ?? "").toLowerCase();
    if (!NATIVE_AGENTS.has(agent)) return [];
    return [{ name: SERVER_NAME, prefix: true }];
  });

  peer.onRequest("mcp.servers.list", async () => {
    await ready;
    if (!adapter?.isConfigured()) return [];
    return [{ name: SERVER_NAME, prefix: true }];
  });

  peer.onRequest("mcp.tools.list", async (params) => {
    await ready;
    if (!service) return { tools: [] };
    noteToolSession(params?.session_id);
    return service.listTools();
  });

  peer.onRequest("mcp.tools.call", async (params) => {
    await ready;
    return dispatchMcp("mcp.tools.call", params);
  });

  // mcp.rewrite: inject the stdio connector for non-Claude host launches.
  peer.onRequest("mcp.rewrite", async (params) => {
    await ready;
    if (!adapter?.isConfigured()) return {};
    return connector.rewrite(params);
  });

  // mcp.cancel: our calls complete quickly, so nothing to abort.
  peer.onNotification("mcp.cancel", () => {});

  // ---- Lifecycle: drop correlations and sockets for sessions that go away. ----

  peer.onNotification("session.lifecycle.changed", async (params) => {
    await ready;
    const kind = params?.kind;
    const gone = params?.session_id && (kind === "deleted" || kind === "trashed" || kind === "archived");
    try {
      if (service) await service.onLifecycle(params);
    } catch {
      log("session lifecycle cleanup failed");
    } finally {
      if (gone) {
        connector.revoke(params.session_id);
        toolSessions.delete(params.session_id);
        try {
          dmReturn?.revoke(params.session_id);
        } catch {
          log("revoking reply fallback failed");
        }
      }
    }
  });
  peer.onNotification("session.status.changed", () => {});

  // ---- Settings changes: re-resolve routing and reconcile the connection. ----

  peer.onNotification("plugin.settings.changed", async () => {
    await ready;
    await applyConfig().catch((err) => log(`settings reload failed: ${err}`));
    await resumed;
    await service?.onRouteChanged().catch(() => log("cancelling held questions failed"));
    await service?.onModeChanged().catch(() => log("switching delivery mode failed"));
  });

  // Plain command invocations have no action for us; ignore them.
  peer.onNotification("plugin.command.invoke", () => {});

  const shutdown = async () => {
    stopping = true;
    adaptive?.stop();
    transfers?.stop();
    service?.stopTimers();
    adapter?.stop();
    try {
      await connector.close();
    } catch {
      /* best effort */
    }
    try {
      await dmReturn?.close();
    } catch {
      /* best effort */
    }
    await status?.close();
  };
  input.on?.("close", shutdown);

  return {
    peer,
    host,
    store,
    ready,
    resumed,
    pending,
    getService: () => service,
    getAdapter: () => adapter,
    getAdaptive: () => adaptive,
    getTransfers: () => transfers,
    getConnector: () => connector,
    getStatus: () => status,
    getDMReturn: () => dmReturn,
    shutdown,
  };
}
