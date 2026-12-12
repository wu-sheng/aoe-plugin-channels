// Thin typed wrappers over the host RPCs this worker calls. Every method here
// is a worker->host request; the capabilities they need are declared in the
// manifest and enforced by the host.

export class Host {
  /** @param {import("./rpc.mjs").Peer} peer */
  constructor(peer) {
    this.peer = peer;
  }

  // ---- Plugin-private durable storage (needs only runtime.worker). ----
  // Quotas: 64 keys, 256-byte keys, 64 KiB values.

  async storageGet(key) {
    const r = await this.peer.request("plugin.storage.get", { key });
    return r?.value ?? null;
  }

  async storageSet(key, value) {
    await this.peer.request("plugin.storage.set", { key, value });
  }

  /** Compare-and-swap. Returns { swapped, current }. */
  async storageCas(key, expected, value) {
    return await this.peer.request("plugin.storage.cas", { key, expected, value });
  }

  async storageRemove(key) {
    const r = await this.peer.request("plugin.storage.remove", { key });
    return r?.removed ?? false;
  }

  // ---- Settings (needs runtime.worker). ----

  async configGet(key) {
    const r = await this.peer.request("config.get", { key });
    return r ?? { value: null, scope: null, revision: 0 };
  }

  // ---- Session listing (needs session.read). ----
  // Used to label a question with the asking session's title and tool.

  async sessionsList() {
    const r = await this.peer.request("sessions.list", {});
    return Array.isArray(r?.sessions) ? r.sessions : [];
  }

  // ---- Deliver a message into any session (needs session.message). ----
  // Returns { disposition, revived }. Throws on error with err.code / err.data
  // (data.kind carries the stable reason, e.g. session_not_found).

  async sessionMessageSend(sessionId, message) {
    return await this.peer.request(
      "sessions.message.send",
      { session_id: sessionId, message },
      { timeoutMs: 26000 }, // the host bounds this call at ~25s.
    );
  }
}
