// Slack Socket Mode client: dependency-free, built on the Node 22 global
// WebSocket and fetch. Opens a connection with apps.connections.open, speaks
// the Socket Mode envelope protocol, acks every envelope immediately, and
// reconnects on disconnect/error/close. The WebSocket and fetch are injectable
// so the whole thing can be driven offline in tests.
//
// There is deliberately NO message-idle timeout: Slack keeps the socket alive
// with WebSocket ping/pong frames, which the native WebSocket answers without
// surfacing a message event, so a quiet channel is healthy, not stale. A dead
// connection surfaces as a close/error (and a stuck open as a missing hello).

const DEFAULT_BASE = "https://slack.com/api";
const OPEN_FETCH_TIMEOUT_MS = 10000;

export class SocketMode {
  /**
   * @param {object} opts
   * @param {string} opts.appToken app-level token (xapp-...)
   * @param {(url:string)=>WebSocket} [opts.wsFactory]
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {string} [opts.baseUrl]
   * @param {(msg:string)=>void} [opts.log]
   * @param {number} [opts.helloTimeoutMs] max wait for `hello` after connect
   * @param {number} [opts.initialBackoffMs]
   * @param {number} [opts.maxBackoffMs]
   */
  constructor({
    appToken,
    wsFactory = (url) => new WebSocket(url),
    fetchImpl = fetch,
    baseUrl = DEFAULT_BASE,
    log = () => {},
    helloTimeoutMs = 10000,
    initialBackoffMs = 1000,
    maxBackoffMs = 30000,
  }) {
    this.appToken = appToken;
    this.wsFactory = wsFactory;
    this.fetchImpl = fetchImpl;
    this.baseUrl = baseUrl;
    this.log = log;
    this.helloTimeoutMs = helloTimeoutMs;
    this.initialBackoffMs = initialBackoffMs;
    this.maxBackoffMs = maxBackoffMs;

    this.handler = () => {};
    this.interactiveHandler = () => {};
    this.stateHandler = () => {};
    this.connected = false; // true only between a hello and the next close/reconnect/stop
    this.stopped = false;
    this.ws = null;
    this.backoff = initialBackoffMs;
    this.helloTimer = null;
  }

  /** @param {(payload:object)=>void} cb receives each events_api `payload`. */
  onEvent(cb) {
    this.handler = cb;
  }

  /** @param {(payload:object)=>void} cb receives each interactive `payload` (after its ack). */
  onInteractive(cb) {
    this.interactiveHandler = cb;
  }

  /** @param {(connected:boolean)=>void} cb told when a hello arrives and when that connection ends. */
  onState(cb) {
    this.stateHandler = cb;
  }

  #setConnected(v) {
    if (this.connected === v) return;
    this.connected = v;
    try {
      this.stateHandler(v);
    } catch {
      this.log("socketmode: state handler error");
    }
  }

  start() {
    this.stopped = false;
    this.#connect();
  }

  stop() {
    this.stopped = true;
    this.#clearTimers();
    this.#closeSocket();
    this.#setConnected(false);
  }

  #clearTimers() {
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.helloTimer = null;
  }

  #closeSocket() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* already closing */
      }
      this.ws = null;
    }
  }

  async #openUrl() {
    const res = await this.fetchImpl(`${this.baseUrl}/apps.connections.open`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.appToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      signal: AbortSignal.timeout(OPEN_FETCH_TIMEOUT_MS),
    });
    const body = await res.json();
    if (!body || !body.ok || !body.url) {
      throw new Error("apps.connections.open did not return a url");
    }
    return body.url;
  }

  async #connect() {
    if (this.stopped) return;
    let url;
    try {
      url = await this.#openUrl();
    } catch {
      this.log("socketmode: could not open a connection, retrying");
      return this.#scheduleReconnect();
    }
    if (this.stopped) return;

    let ws;
    try {
      ws = this.wsFactory(url);
    } catch {
      this.log("socketmode: could not create a socket, retrying");
      return this.#scheduleReconnect();
    }
    this.ws = ws;

    this.helloTimer = setTimeout(() => {
      if (this.ws !== ws) return;
      this.log("socketmode: no hello in time, reconnecting");
      this.#reconnect();
    }, this.helloTimeoutMs);

    // Guard every handler on identity: a superseded socket must not drive state.
    ws.addEventListener("message", (ev) => {
      if (this.ws !== ws) return;
      this.#onMessage(ev.data);
    });
    ws.addEventListener("close", () => {
      if (this.ws === ws) this.#reconnect();
    });
    ws.addEventListener("error", () => {
      // A 'close' normally follows; reconnect defensively if it does not.
      if (this.ws === ws) this.#reconnect();
    });
  }

  #reconnect() {
    if (this.stopped) return;
    this.#setConnected(false);
    this.#clearTimers();
    this.#closeSocket();
    this.#scheduleReconnect();
  }

  #scheduleReconnect() {
    if (this.stopped) return;
    const delay = Math.min(this.backoff, this.maxBackoffMs);
    this.backoff = Math.min(this.backoff * 2, this.maxBackoffMs);
    setTimeout(() => this.#connect(), delay).unref?.();
  }

  #onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(typeof data === "string" ? data : data.toString());
    } catch {
      return; // ignore a non-JSON frame; never log its contents.
    }
    switch (msg.type) {
      case "hello":
        if (this.helloTimer) clearTimeout(this.helloTimer);
        this.helloTimer = null;
        this.backoff = this.initialBackoffMs; // healthy connection: reset backoff.
        this.#setConnected(true);
        return;
      case "disconnect":
        // Slack asks us to reconnect (e.g. refresh_requested). Open a fresh one.
        this.log("socketmode: server asked to reconnect");
        return this.#reconnect();
      case "events_api":
      case "slash_commands":
      case "interactive": {
        // Ack within Slack's 3s window, before any processing.
        if (msg.envelope_id) this.#ack(msg.envelope_id);
        const handler =
          msg.type === "events_api" ? this.handler : msg.type === "interactive" ? this.interactiveHandler : null;
        if (handler && msg.payload && typeof msg.payload === "object") {
          try {
            handler(msg.payload);
          } catch {
            this.log(`socketmode: ${msg.type} handler error`);
          }
        }
        return;
      }
      default:
        return; // pings/unknown control frames: ignore.
    }
  }

  #ack(envelopeId) {
    try {
      this.ws?.send(JSON.stringify({ envelope_id: envelopeId }));
    } catch {
      this.log("socketmode: ack failed");
    }
  }
}
