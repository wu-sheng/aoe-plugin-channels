// Newline-delimited JSON-RPC 2.0 over stdio, the AoE plugin worker protocol.
//
// One socket, two directions. The host sends us requests (string ids like
// "h-1", e.g. mcp.tools.call) and notifications (no id, e.g.
// session.lifecycle.changed); we answer requests on the same stream. We also
// originate our own requests to the host (plugin.storage.*,
// sessions.message.send) and read their responses back on stdin.
//
// Demux rule: a line carrying a `method` is a host->worker request (reply when
// it has an id) or notification (never reply). A line with an `id` and no
// `method` is the response to one of our outgoing calls.

import { createInterface } from "node:readline";

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

export class Peer {
  /**
   * @param {object} opts
   * @param {NodeJS.ReadableStream} opts.input
   * @param {NodeJS.WritableStream} opts.output
   * @param {(msg: string) => void} [opts.log] diagnostics sink (stderr)
   */
  constructor({ input, output, log = () => {} }) {
    this.output = output;
    this.log = log;
    this.handlers = new Map();
    this.notificationHandlers = new Map();
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    this.rl = createInterface({ input, crlfDelay: Infinity });
    this.rl.on("line", (line) => this.#onLine(line));
    this.rl.on("close", () => this.#onClose());
  }

  /** Register a request handler. Return value (or thrown error) becomes the reply. */
  onRequest(method, handler) {
    this.handlers.set(method, handler);
  }

  /** Register a fire-and-forget notification handler. */
  onNotification(method, handler) {
    this.notificationHandlers.set(method, handler);
  }

  /** Originate a request to the host; resolves with its `result`. */
  request(method, params = {}, { timeoutMs = 20000 } = {}) {
    if (this.closed) return Promise.reject(new Error("peer closed"));
    const id = `w-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`host request ${method} timed out`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.#write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Originate a notification to the host (no reply). */
  notify(method, params = {}) {
    this.#write({ jsonrpc: "2.0", method, params });
  }

  #write(obj) {
    if (this.closed) return;
    try {
      this.output.write(JSON.stringify(obj) + "\n");
    } catch {
      this.log("write failed");
    }
  }

  #reply(id, result) {
    this.#write({ jsonrpc: "2.0", id, result });
  }

  #replyError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    this.#write({ jsonrpc: "2.0", id, error });
  }

  #onLine(line) {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      // Never log the raw line: it is untrusted and could carry sensitive data.
      this.log("parse error");
      this.#replyError(null, PARSE_ERROR, "parse error");
      return;
    }
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
      this.#replyError(null, INVALID_REQUEST, "expected a JSON-RPC object");
      return;
    }
    if (typeof msg.method === "string") {
      this.#dispatchInbound(msg);
    } else if (msg.id !== undefined && msg.id !== null) {
      this.#resolveOutbound(msg);
    } else {
      this.log("ignoring an unrecognized line");
    }
  }

  #resolveOutbound(msg) {
    const waiter = this.pending.get(msg.id);
    if (!waiter) {
      this.log("response for an unknown request id");
      return;
    }
    this.pending.delete(msg.id);
    clearTimeout(waiter.timer);
    if (msg.error) {
      const err = new Error(msg.error.message || "host error");
      err.code = msg.error.code;
      err.data = msg.error.data;
      waiter.reject(err);
    } else {
      waiter.resolve(msg.result);
    }
  }

  #dispatchInbound(msg) {
    const isRequest = msg.id !== undefined && msg.id !== null;
    if (!isRequest) {
      const handler = this.notificationHandlers.get(msg.method);
      if (handler) {
        Promise.resolve()
          .then(() => handler(msg.params ?? {}))
          .catch(() => this.log(`notification ${msg.method} failed`));
      }
      return;
    }
    const handler = this.handlers.get(msg.method);
    if (!handler) {
      this.#replyError(msg.id, METHOD_NOT_FOUND, `unknown method ${msg.method}`);
      return;
    }
    Promise.resolve()
      .then(() => handler(msg.params ?? {}))
      .then((result) => this.#reply(msg.id, result ?? {}))
      .catch((err) => {
        // Log the method only; never the error payload (may carry untrusted text).
        this.log(`request ${msg.method} failed`);
        // Relay an intentional structured error (numeric code) faithfully,
        // including its data; otherwise answer a generic internal error so no
        // unexpected internal text leaks.
        if (Number.isInteger(err?.code)) {
          this.#replyError(msg.id, err.code, err.message ?? "error", err.data);
        } else {
          this.#replyError(msg.id, INTERNAL_ERROR, "handler failed");
        }
      });
  }

  #onClose() {
    this.closed = true;
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("stdin closed"));
    }
    this.pending.clear();
  }
}

export const codes = { PARSE_ERROR, INVALID_REQUEST, METHOD_NOT_FOUND, INTERNAL_ERROR };
