// Auto-leave countdown (desktop autoLeave:true) and the "auto" block in the
// Slack status file. Fake clock and timers, temp files, fake native reader,
// fake Slack from the harness. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeHarness, delay } from "./harness.mjs";
import { eventsDbPath } from "../src/dashboard.mjs";
import { classify, readDesktopState } from "../src/adaptive.mjs";

const T0 = 1_700_000_000_000;
const WIN = 1_800_000;
const PID = 515151;
const SETTINGS = {
  team_id: "T_TEST",
  channel_id: "C_TEST",
  allowed_user_ids: ["Ualice"],
  question_ttl_minutes: 1440,
  max_active_questions: 50,
  dashboard_wait_seconds: 120,
  dashboard_activity_window_seconds: 1800,
  slack_activity_window_seconds: 300,
  blocking_question_timeout_seconds: 3600, // longer than the window: expiry alone must release
  dashboard_url: "https://dash.example",
};
const SESSIONS = [
  { id: "s1-aaaa", title: "Charts", tool: "codex" },
  { id: "s2-bbbb", title: "Other", tool: "kiro" },
];
const AUTO = (webAt, autoLeave = true) => ({ mode: "auto", online: true, webAt, ...(autoLeave ? { autoLeave } : {}) });

async function setup({ desk, settings = SETTINGS } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aoe-ch-autoleave-"));
  const env = { XDG_CONFIG_HOME: dir };
  const dbPath = eventsDbPath(env);
  mkdirSync(join(dir, "agent-of-empires"), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE acp_events (session_id TEXT, seq INTEGER, discriminant TEXT, created_at TEXT, event_json TEXT)");
  db.close();
  let seq = 0;
  const prompt = (sessionId) => {
    const d = new DatabaseSync(dbPath);
    d.prepare("INSERT INTO acp_events VALUES (?, ?, ?, ?, ?)").run(
      sessionId,
      ++seq,
      "UserPromptSent",
      "x",
      JSON.stringify({ UserPromptSent: { text: "t", origin: "dashboard" } }),
    );
    d.close();
  };
  const clock = { t: T0 };
  const armed = new Map();
  let n = 0;
  const timers = {
    setTimeout: (fn, ms) => {
      armed.set(++n, { fn, at: clock.t + ms });
      return n;
    },
    clearTimeout: (id) => armed.delete(id),
  };
  const fire = async () => {
    for (const [id, tm] of [...armed]) {
      if (tm.at <= clock.t) {
        armed.delete(id);
        tm.fn();
      }
    }
    await delay(120);
  };
  const statePath = join(dir, "channels.json");
  const statusPath = join(dir, "slack-status.json");
  let current = desk ?? null;
  const writeDesk = () => {
    if (current === null) return rmSync(statePath, { force: true });
    writeFileSync(statePath + ".tmp", JSON.stringify({ updatedAt: clock.t, ...current }));
    renameSync(statePath + ".tmp", statePath);
  };
  const setDesk = (d) => {
    current = d;
    writeDesk();
  };
  writeDesk();
  const nat = { webAt: 0, pending: [] };
  const h = makeHarness({
    settings,
    sessions: SESSIONS,
    env,
    now: () => clock.t,
    timers,
    presencePath: statePath,
    readNative: async (_p, ids) => ({ webAt: nat.webAt, pending: nat.pending.filter((p) => ids.includes(p.sessionId)) }),
    statusPath,
    statusOptions: { pid: PID, isAlive: () => false },
  });
  await h.worker.ready;
  await h.worker.resumed;
  const ws = await h.waitForSocket();
  ws.deliver({ type: "hello" });
  await fire();
  await h.worker.getStatus().chain;
  const step = async (ms) => {
    clock.t += ms;
    writeDesk();
    await fire();
    await h.worker.getStatus().chain;
  };
  const status = () => (existsSync(statusPath) ? JSON.parse(readFileSync(statusPath, "utf8")) : null);
  const stop = async () => {
    await h.worker.shutdown();
    h.stop();
    await delay(30);
    rmSync(dir, { recursive: true, force: true });
  };
  return { h, ws, clock, nat, prompt, setDesk, step, status, stop };
}

const ask = (h, session, question) =>
  h.host.request("mcp.tools.call", { server: "channels", session_id: session, name: "ask", arguments: { question } });

test("readDesktopState keeps only an explicit autoLeave:true", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aoe-ch-autoleave-state-"));
  const p = join(dir, "channels.json");
  try {
    const put = (o) => writeFileSync(p, JSON.stringify({ mode: "auto", online: true, webAt: 5, updatedAt: T0, ...o }));
    put({ autoLeave: true });
    assert.deepEqual(await readDesktopState(p, T0), { mode: "auto", online: true, webAt: 5, autoLeave: true });
    for (const v of [false, "true", 1, null]) {
      put({ autoLeave: v });
      assert.deepEqual(await readDesktopState(p, T0), { mode: "auto", online: true, webAt: 5 }, String(v));
    }
    put({});
    assert.deepEqual(await readDesktopState(p, T0), { mode: "auto", online: true, webAt: 5 });
    put({ autoLeave: true, updatedAt: T0 - 40_000 }); // stale: unknown, as before
    assert.equal(await readDesktopState(p, T0), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classify: autoLeave expiry boundary and unchanged rules", () => {
  const w = { webWindowMs: WIN, slackWindowMs: 300_000 };
  const now = T0;
  // Boundary: strong until the window, immediate at exactly webWindowMs.
  assert.equal(classify({ ...w, now, desk: AUTO(now - WIN + 1) }), "strong");
  assert.equal(classify({ ...w, now, desk: AUTO(now - WIN) }), "immediate");
  assert.equal(classify({ ...w, now, desk: AUTO(now - WIN - 1) }), "immediate");
  // The native dashboard time counts too: max(webAt, nativeWebAt).
  assert.equal(classify({ ...w, now, desk: AUTO(now - WIN), nativeWebAt: now - 1 }), "strong");
  assert.equal(classify({ ...w, now, desk: AUTO(0), nativeWebAt: now - WIN }), "immediate");
  // No web timestamp at all: weak/old rules.
  assert.equal(classify({ ...w, now, desk: AUTO(0) }), "wait");
  // Without autoLeave (absent or older desktop): weak, as before.
  assert.equal(classify({ ...w, now, desk: AUTO(now - WIN, false) }), "wait");
  // Window 0 never triggers the countdown.
  assert.equal(classify({ ...w, webWindowMs: 0, now, desk: AUTO(now - 1) }), "wait");
  // Unknown desktop state: no countdown even with native activity.
  assert.equal(classify({ ...w, now, desk: null, nativeWebAt: now - WIN }), "wait");
  // Existing immediate cases still hold.
  assert.equal(classify({ ...w, now, desk: { ...AUTO(now), mode: "leaving" } }), "immediate");
  assert.equal(classify({ ...w, now, desk: { ...AUTO(now), online: false } }), "immediate");
  assert.equal(classify({ ...w, now, desk: AUTO(now - 2000), slackAt: now - 1000 }), "immediate");
  // Fresh input restores strong.
  assert.equal(classify({ ...w, now, desk: AUTO(now - 1000), slackAt: now - 2000 }), "strong");
});

test("expiry releases a held unanswered question once, suppresses the answered one, and reminds a native request", async () => {
  const s = await setup({ desk: AUTO(T0) });
  try {
    const r1 = await ask(s.h, "s1-aaaa", "Held?");
    assert.match(r1.content[0].text, /NOT been sent/);
    await ask(s.h, "s2-bbbb", "Answered?");
    s.nat.pending = [{ sessionId: "s1-aaaa", kind: "approval", nonce: "n1", createdAt: T0 + 1000 }];
    await s.step(5000);
    s.prompt("s2-bbbb"); // answered in the dashboard
    await s.step(WIN - 10_000); // T0 + 1_795_000: still strong
    assert.equal(s.h.posted.length, 0);
    await s.step(5000); // exactly at expiry
    const texts = s.h.posted.map((p) => p.text);
    assert.equal(texts.length, 2, texts.join("\n---\n"));
    assert.ok(texts.some((t) => /Held\?/.test(t)));
    assert.ok(!texts.some((t) => /Answered\?/.test(t)));
    assert.ok(texts.some((t) => /approval/.test(t) && /dashboard only/.test(t)));
    await s.step(5000);
    await s.step(60_000);
    assert.equal(s.h.posted.length, 2, "never twice");
    // New questions now post immediately; fresh input restores strong.
    const r3 = await ask(s.h, "s2-bbbb", "Now?");
    assert.match(r3.content[0].text, /^Posted your question/);
    s.setDesk(AUTO(s.clock.t));
    const r4 = await ask(s.h, "s1-aaaa", "Later?");
    assert.match(r4.content[0].text, /NOT been sent/);
  } finally {
    await s.stop();
  }
});

test("without autoLeave the same timeline stays weak (old behavior)", async () => {
  const s = await setup({ desk: AUTO(T0, false) });
  try {
    await ask(s.h, "s1-aaaa", "Held?");
    await s.step(WIN + 5000);
    assert.equal(s.h.posted.length, 0); // held under strong stays quiet when presence turns weak
  } finally {
    await s.stop();
  }
});

test("status file carries auto inputs while connected; refreshed every 10s; dropped on disconnect and when disabled", async () => {
  const s = await setup({ desk: AUTO(T0) });
  try {
    assert.deepEqual(s.status(), {
      connected: true,
      updatedAt: T0,
      pid: PID,
      auto: { webWindowMs: WIN, nativeWebAt: 0, slackAt: 0, slackWindowMs: 300_000 },
    });
    // Slack activity and native dashboard activity appear at the next refresh.
    const slackMs = T0 + 2000;
    s.clock.t = T0 + 3000;
    s.ws.deliver({
      type: "events_api",
      envelope_id: "env-a",
      payload: {
        team_id: "T_TEST",
        event_id: "a1",
        event: { type: "message", channel: "C_TEST", user: "Ualice", text: "hi", ts: (slackMs / 1000).toFixed(6) },
      },
    });
    await delay(80);
    s.nat.webAt = T0 + 4000;
    await s.step(7000); // T0 + 10_000: poll + status refresh
    const st = s.status();
    assert.equal(st.updatedAt, T0 + 10_000);
    assert.deepEqual(st.auto, { webWindowMs: WIN, nativeWebAt: T0 + 4000, slackAt: slackMs, slackWindowMs: 300_000 });
    assert.deepEqual(Object.keys(st).sort(), ["auto", "connected", "pid", "updatedAt"]);
    for (const v of Object.values(st.auto)) assert.ok(Number.isSafeInteger(v));

    // Route change clears the route-scoped Slack time.
    await s.h.reconfigure({ channel_id: "C_OTHER" });
    await s.step(10_000);
    assert.equal(s.status().connected, true);
    assert.equal(s.status().auto.slackAt, 0);

    s.ws.close();
    await delay(80);
    await s.h.worker.getStatus().chain;
    const off = s.status();
    assert.equal(off.connected, false);
    assert.equal(off.auto, undefined);
  } finally {
    await s.stop();
  }
});

test("adaptive disabled publishes no status and no auto block", async () => {
  const s = await setup({ desk: AUTO(T0), settings: { ...SETTINGS, dashboard_activity_window_seconds: 0 } });
  try {
    assert.equal(s.status(), null);
  } finally {
    await s.stop();
  }
});
