// Slack status file for the desktop ({connected, updatedAt, pid}). Every test
// writes under a fresh temporary directory, with fake timers and the fake
// Slack from the harness; nothing touches HOME or the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeHarness, delay } from "./harness.mjs";
import { slackStatusPath, defaultIsAlive } from "../src/status.mjs";

const T0 = 1_700_000_000_000;
const PID = 424242;
const AUTO_DEFAULT = { webWindowMs: 1_800_000, nativeWebAt: 0, slackAt: 0, slackWindowMs: 300_000 };
const SETTINGS = {
  team_id: "T_TEST",
  channel_id: "C_TEST",
  allowed_user_ids: ["Ualice"],
  dashboard_activity_window_seconds: 1800,
};

function fakeTime() {
  const clock = { t: T0 };
  const armed = new Map();
  let n = 0;
  return {
    clock,
    armed,
    now: () => clock.t,
    timers: {
      setTimeout: (fn, ms) => {
        armed.set(++n, { fn, at: clock.t + ms });
        return n;
      },
      clearTimeout: (id) => armed.delete(id),
    },
    async advance(ms) {
      clock.t += ms;
      for (const [id, tm] of [...armed]) {
        if (tm.at <= clock.t) {
          armed.delete(id);
          tm.fn();
        }
      }
      await delay(30);
    },
  };
}

function setup({ settings = SETTINGS, statusFile, credentials, authOk, isAlive = () => false, nest = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aoe-ch-status-"));
  const time = fakeTime();
  const path = statusFile ?? join(dir, nest, "slack-status.json");
  const h = makeHarness({
    settings,
    credentials,
    authOk,
    env: { XDG_CONFIG_HOME: dir },
    now: time.now,
    timers: time.timers,
    presencePath: join(dir, "channels.json"),
    readNative: async () => ({ webAt: 0, pending: [] }),
    statusPath: path,
    statusOptions: { pid: PID, isAlive },
  });
  const settle = async () => {
    await delay(30);
    await h.worker.getStatus().chain;
  };
  const read = () => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);
  const stop = async () => {
    await h.worker.ready;
    await h.worker.resumed;
    await h.worker.shutdown();
    h.stop();
    await settle();
    rmSync(dir, { recursive: true, force: true });
  };
  return { h, time, dir, path, settle, read, stop };
}

async function connect(t) {
  await t.h.worker.ready;
  const ws = await t.h.waitForSocket();
  ws.deliver({ type: "hello" });
  await t.settle();
  return ws;
}

test("the production path is fixed under HOME and the harness default publishes nothing", async () => {
  assert.match(slackStatusPath(), /\/\.local\/state\/remote-dev-desktop\/slack-status\.json$/);
  const h = makeHarness({ settings: SETTINGS });
  assert.equal(h.worker.getStatus(), null);
  await h.worker.ready;
  await h.worker.resumed;
  await h.worker.shutdown();
  h.stop();
  await delay(30);
});

test("defaultIsAlive rejects pids that are not a single valid process", () => {
  for (const pid of [0, -1, -process.pid, 4_194_305, 1.5, NaN, "1"]) assert.equal(defaultIsAlive(pid), false, String(pid));
  assert.equal(defaultIsAlive(process.pid), true);
});

test("unconfigured fresh start writes nothing and arms no timers", async () => {
  const t = setup({ settings: {} });
  await t.h.worker.ready;
  await t.settle();
  assert.equal(t.read(), null);
  assert.equal(t.time.armed.size, 0);
  await t.stop();
  assert.equal(existsSync(t.path), false);
});

test("connected:true only after hello; exact private format; refreshed every 10s", async () => {
  const t = setup({ nest: "state/rdd" });
  await t.h.worker.ready;
  await t.h.waitForSocket();
  await t.settle();
  assert.equal(t.read(), null, "no hello yet: nothing published");
  await connect(t);
  const s = t.read();
  assert.deepEqual(s, { connected: true, updatedAt: T0, pid: PID, auto: AUTO_DEFAULT });
  assert.equal(statSync(t.path).mode & 0o777, 0o600);
  assert.equal(statSync(join(t.dir, "state/rdd")).mode & 0o777, 0o700);
  const raw = readFileSync(t.path, "utf8");
  assert.ok(!raw.includes("xoxb") && !raw.includes("xapp") && !raw.includes("T_TEST"));
  await t.time.advance(10_000);
  await t.settle();
  assert.deepEqual(t.read(), { connected: true, updatedAt: T0 + 10_000, pid: PID, auto: AUTO_DEFAULT });
  await t.stop();
});

test("close and disconnect invalidate; the next hello restores", async () => {
  const t = setup();
  const ws = await connect(t);
  ws.close();
  await t.settle();
  assert.equal(t.read().connected, false);
  assert.equal(t.time.armed.size, 1, "only the adaptive poll; no status refresh while offline");
  await delay(1100); // SocketMode's first reconnect backoff
  assert.equal(t.h.sockets.length, 2);
  const ws2 = t.h.sockets[1];
  ws2.deliver({ type: "hello" });
  await t.settle();
  assert.equal(t.read().connected, true);
  ws2.deliver({ type: "disconnect", reason: "refresh_requested" });
  await t.settle();
  assert.equal(t.read().connected, false);
  await t.stop();
});

test("disabling adaptive delivery, deconfiguring or changing identity go offline", async () => {
  const creds = { botToken: "xoxb-test", appToken: "xapp-test" };
  const t = setup({ credentials: creds });
  await connect(t);
  await t.h.reconfigure({ dashboard_activity_window_seconds: 0 });
  await t.settle();
  assert.equal(t.read().connected, false);
  assert.equal(t.time.armed.size, 0, "no idle timers when disabled");

  await t.h.reconfigure({ dashboard_activity_window_seconds: 1800 });
  await t.settle();
  assert.equal(t.read().connected, true, "same socket still said hello");

  creds.appToken = "xapp-other";
  await t.h.reconfigure({});
  await t.settle();
  assert.equal(t.read().connected, false, "identity change drops the old connection");
  await t.h.waitForSocket();
  t.h.sockets.at(-1).deliver({ type: "hello" });
  await t.settle();
  assert.equal(t.read().connected, true);

  await t.h.reconfigure({ channel_id: "" });
  await t.settle();
  assert.equal(t.read().connected, false);
  assert.equal(t.time.armed.size, 0);
  await t.stop();
});

test("shutdown writes offline", async () => {
  const t = setup();
  await connect(t);
  t.h.stop();
  await t.settle();
  assert.equal(t.read().connected, false);
  assert.equal(t.read().pid, PID);
  rmSync(t.dir, { recursive: true, force: true });
});

test("failed auth never publishes connected", async () => {
  const t = setup({ authOk: false });
  await t.h.worker.ready;
  await t.settle();
  assert.equal(t.h.sockets.length, 0);
  assert.equal(t.read(), null);
  await t.stop();
});

test("a dead worker's stale connected:true is cleared on an unconfigured start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aoe-ch-status-old-"));
  const file = join(dir, "slack-status.json");
  writeFileSync(file, JSON.stringify({ connected: true, updatedAt: 1, pid: 99 }), { mode: 0o600 });
  const t = setup({ settings: {}, statusFile: file, isAlive: () => false });
  await t.h.worker.ready;
  await t.settle();
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { connected: false, updatedAt: T0, pid: PID });
  await t.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("an old worker stopping never clobbers a newer live worker's status", async () => {
  const t = setup({ isAlive: (pid) => pid === 777 });
  await connect(t);
  // A newer worker (pid 777) takes over the file.
  writeFileSync(t.path, JSON.stringify({ connected: true, updatedAt: T0 + 1, pid: 777 }));
  await t.time.advance(10_000); // our refresh must not take it back
  await t.settle();
  assert.equal(t.read().pid, 777);
  t.h.stop();
  await t.settle();
  assert.deepEqual(t.read(), { connected: true, updatedAt: T0 + 1, pid: 777 });
  rmSync(t.dir, { recursive: true, force: true });
});

test("a write error fails offline without throwing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aoe-ch-status-bad-"));
  const blocker = join(dir, "notadir");
  writeFileSync(blocker, "x");
  const t = setup({ statusFile: join(blocker, "slack-status.json") });
  await connect(t);
  assert.equal(t.h.worker.getStatus().published, null);
  assert.equal(existsSync(join(blocker, "slack-status.json")), false);
  await t.stop();
  rmSync(dir, { recursive: true, force: true });
});
