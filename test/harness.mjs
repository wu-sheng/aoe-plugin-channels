// Offline test harness. Builds the worker over in-memory streams with a
// simulated host (settings, sessions.list, plugin.storage,
// sessions.message.send) on the other end, and a fake Slack web API +
// WebSocket so nothing touches the network. Slack tokens are injected via
// loadCredentials, never through the environment.

import { PassThrough } from "node:stream";
import { Peer } from "../src/rpc.mjs";
import { startWorker } from "../src/worker.mjs";

/** A WHATWG-shaped WebSocket the test drives by hand. */
export class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = { open: [], message: [], close: [], error: [] };
    this.sent = [];
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open", {});
    });
  }
  addEventListener(type, cb) {
    (this.listeners[type] ||= []).push(cb);
  }
  emit(type, ev) {
    for (const cb of this.listeners[type] || []) cb(ev);
  }
  deliver(obj) {
    this.emit("message", { data: JSON.stringify(obj) });
  }
  send(data) {
    this.sent.push(typeof data === "string" ? JSON.parse(data) : data);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", {});
  }
  acks() {
    return this.sent.filter((m) => m && m.envelope_id).map((m) => m.envelope_id);
  }
}

const DEFAULT_CREDENTIALS = { botToken: "xoxb-test", appToken: "xapp-test" };

export function makeHarness({
  settings = {},
  credentials = DEFAULT_CREDENTIALS,
  sessions = [],
  authTeam, // team_id auth.test reports (defaults to settings.team_id)
  authOk = true,
  now,
  env = {},
  timers,
  presencePath,
  readNative,
  statusPath, // temporary Slack status file; publishing stays off without one
  statusOptions,
  storage: sharedStorage, // pass a Map to simulate a worker restart over the same storage
} = {}) {
  const hostToWorker = new PassThrough();
  const workerToHost = new PassThrough();

  // Mutable so tests can reconfigure routing and the session list at runtime.
  const state = { settings: { ...settings }, sessions: [...sessions], authTeam, authOk };

  const storage = sharedStorage ?? new Map();
  const messages = []; // { session_id, message }
  const posted = []; // Slack chat.postMessage bodies
  const sockets = []; // FakeWebSocket instances created
  let messageError = null;
  let tsSeq = 1000;

  const fetchImpl = async (url, opts = {}) => {
    const path = String(url).split("/").pop();
    const body = opts.body ? JSON.parse(opts.body) : {};
    const json = (obj) => ({ json: async () => obj });
    if (path === "auth.test") {
      if (!state.authOk) return json({ ok: false, error: "invalid_auth" });
      return json({ ok: true, user_id: "Ubot", team_id: state.authTeam ?? state.settings.team_id ?? "T_TEST" });
    }
    if (path === "apps.connections.open") {
      return json({ ok: true, url: "ws://fake.local/link" });
    }
    if (path === "chat.postMessage") {
      const ts = `${tsSeq++}.0001`;
      posted.push({ ...body, ts });
      return json({ ok: true, ts, channel: body.channel });
    }
    return json({ ok: false, error: "unknown_method" });
  };

  const wsFactory = (url) => {
    const ws = new FakeWebSocket(url);
    sockets.push(ws);
    return ws;
  };

  const worker = startWorker({
    input: hostToWorker,
    output: workerToHost,
    env,
    timers,
    presencePath,
    readNative,
    statusPath,
    statusOptions,
    fetchImpl,
    wsFactory,
    now,
    loadCredentials: () => credentials,
    log: () => {},
  });

  // The simulated host side.
  const host = new Peer({ input: workerToHost, output: hostToWorker, log: () => {} });
  host.onRequest("config.get", ({ key }) => ({
    value: key in state.settings ? state.settings[key] : null,
    scope: key in state.settings ? "global" : "default",
    revision: 1,
  }));
  host.onRequest("sessions.list", () => ({ sessions: state.sessions }));
  host.onRequest("plugin.storage.get", ({ key }) => ({ value: storage.has(key) ? storage.get(key) : null }));
  host.onRequest("plugin.storage.set", ({ key, value }) => {
    storage.set(key, JSON.parse(JSON.stringify(value))); // like the real host: no shared references
    return {};
  });
  host.onRequest("plugin.storage.remove", ({ key }) => ({ removed: storage.delete(key) }));
  host.onRequest("sessions.message.send", ({ session_id, message }) => {
    if (messageError) {
      const err = new Error(messageError.kind);
      err.code = -32001;
      err.data = { kind: messageError.kind };
      throw err;
    }
    messages.push({ session_id, message });
    return { disposition: "sent", revived: false };
  });

  return {
    worker,
    host,
    storage,
    messages,
    posted,
    sockets,
    state,
    setMessageError: (e) => {
      messageError = e;
    },
    /** Change settings at runtime and notify the worker, like the host would. */
    async reconfigure(patch) {
      Object.assign(state.settings, patch);
      host.notify("plugin.settings.changed", { revision: 2, changed_keys: Object.keys(patch) });
      await delay(30);
    },
    async waitForSocket(timeoutMs = 1000) {
      const start = Date.now();
      while (sockets.length === 0) {
        if (Date.now() - start > timeoutMs) throw new Error("no socket opened");
        await delay(5);
      }
      const ws = sockets[sockets.length - 1];
      await delay(10);
      return ws;
    },
    stop() {
      worker.shutdown();
      host.rl.close();
      hostToWorker.end();
      workerToHost.end();
    },
  };
}

export function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
