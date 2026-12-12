#!/usr/bin/env node
// AoE Channels worker entrypoint. The host launches this executable and speaks
// newline-delimited JSON-RPC 2.0 over stdio. Node 22.15+ provides the global
// WebSocket and fetch this worker relies on; it has no third-party deps.
import { startWorker } from "../src/worker.mjs";

const worker = startWorker();

// Stop cleanly on the host's stop signals: EOF on stdin, or a termination
// signal. shutdown() closes the Slack socket and removes connector sockets.
let exiting = false;
const bye = async () => {
  if (exiting) return;
  exiting = true;
  try {
    await worker.shutdown();
  } finally {
    process.exit(0);
  }
};
process.stdin.on("end", bye);
process.stdin.on("close", bye);
process.on("SIGTERM", bye);
process.on("SIGINT", bye);
