/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
/**
 * CINE-028 Stage B: owner-gated hosted staging smoke (2–5 players) at the exact checked-out HEAD.
 *
 * Runs ONLY from .github/workflows/cine028-hosted-smoke.yml (protected `cine026-staging` environment),
 * against the single owner-designated staging project. It never runs migrations, never touches rows it
 * did not create, and refuses to start when the staging tenant already holds rooms of unknown ownership.
 *
 * Topology (same as the Stage A rehearsal, but with the real hosted services):
 *   - two `next start` instances (NODE_ENV=production) sharing the staging PostgreSQL via the session pooler
 *     with strict TLS, a per-run random CINEMATCH_CAPABILITY_SECRET, and a hermetic 20-title TMDB preload
 *     (no TMDB credential needed; only the staging Supabase host is reachable over https.request);
 *   - `scripts/realtime-worker.ts` (NODE_ENV=production) dispatching the outbox to the REAL Supabase Realtime;
 *   - for every room, every member subscribes to the private channel exactly like the browser client
 *     (POST /realtime-token -> supabase-js setAuth -> channel(room:<id>, private)) and must receive the
 *     {roomId, version} hints, including the final MATCHED version;
 *   - a cross-room negative: a token for room X must not receive room Y's broadcasts;
 *   - `npm run rooms:sweep -- --dry-run` (read-only) against staging;
 *   - retention-compliant cleanup of exactly the rooms this run created, then an empty-tenant readback.
 *
 * Exclusive window: holds the same advisory lease as the CINE-026 hosted harness
 * ("cinematch:hosted-qualification") for the whole run, so the two harnesses never overlap.
 *
 *   node scripts/cine028/hosted-smoke.cjs --self-test           # guard tests, no network
 *   node scripts/cine028/hosted-smoke.cjs --out <report.json>   # the hosted run (workflow only)
 */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { freePort } = require("./pg-cluster.cjs");
const R = require("./runtime-rehearsal.cjs");

const PROJECT = "dmrbticnsczhyaiftrar";
const SUPABASE_URL = `https://${PROJECT}.supabase.co`;
const LEASE_KEY = "cinematch:hosted-qualification";
const REQUIRED = ["SUPABASE_PG_HOST", "SUPABASE_PG_USER", "SUPABASE_PG_PASSWORD", "SUPABASE_SECRET_KEY", "SUPABASE_JWT_SECRET", "SUPABASE_PUBLISHABLE_KEY"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Validates consent and the target before any connection. Returns non-secret target facts only. */
function validateHostedEnv(env) {
  assert.equal(env.CINE028_STAGING_PROJECT, PROJECT, "STAGING_CONSENT_REQUIRED: CINE028_STAGING_PROJECT must name the designated project");
  assert.equal(env.CINE028_EXCLUSIVE_WINDOW, "true", "EXCLUSIVE_WINDOW_REQUIRED");
  for (const name of ["DATABASE_URL", "CINEMATCH_SQLITE_PATH", "CINEMATCH_ALLOW_LOCAL_SQLITE_IN_PROD", "CINEMATCH_ALLOW_LOCAL_REALTIME"]) {
    assert.ok(!(env[name] ?? "").trim(), `FORBIDDEN_ENV: ${name} must be unset for the hosted smoke`);
  }
  for (const name of REQUIRED) assert.ok((env[name] ?? "").trim(), `MISSING_ENV: ${name}`);
  const host = env.SUPABASE_PG_HOST.trim();
  const user = env.SUPABASE_PG_USER.trim();
  const direct = host === `db.${PROJECT}.supabase.co` && user === "postgres";
  const pooler = /^aws-\d+-ap-northeast-2\.pooler\.supabase\.com$/.test(host) && user === `postgres.${PROJECT}`;
  assert.ok(direct || pooler, "WRONG_TARGET: PG host/user must identify the designated staging project");
  assert.ok(!env.SUPABASE_PG_PORT || env.SUPABASE_PG_PORT === "5432", "WRONG_PORT: session pooler/direct 5432 only (transaction pooler forbidden)");
  assert.ok(!env.SUPABASE_PG_SSLMODE || ["require", "verify-full"].includes(env.SUPABASE_PG_SSLMODE), "TLS_REQUIRED");
  if (env.SUPABASE_URL) assert.equal(env.SUPABASE_URL, SUPABASE_URL, "WRONG_TARGET: SUPABASE_URL");
  return { project: PROJECT, pgEndpoint: direct ? "direct" : "session-pooler" };
}

function pgConfig(env) {
  return {
    host: env.SUPABASE_PG_HOST.trim(), port: 5432, database: "postgres", user: env.SUPABASE_PG_USER.trim(), password: env.SUPABASE_PG_PASSWORD,
    ssl: { rejectUnauthorized: true, servername: env.SUPABASE_PG_HOST.trim(), ca: fs.readFileSync(path.join(R.REPO_ROOT, "src/db/supabase-root-ca.crt"), "utf8") },
    connectionTimeoutMillis: 10000, statement_timeout: 10000, query_timeout: 12000,
  };
}

/** Subscribes like the browser client. Resolves once SUBSCRIBED (or reports the terminal state). */
async function subscribe({ origin, roomId, cookie, topicRoomId = roomId, publishableKey }) {
  const { createClient } = require(path.join(R.REPO_ROOT, "node_modules/@supabase/supabase-js"));
  const tokenRes = await R.api(origin, `/api/rooms/${roomId}/realtime-token`, { method: "POST", cookie, body: {} });
  assert.equal(tokenRes.status, 200, "realtime-token");
  const client = createClient(SUPABASE_URL, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  await client.realtime.setAuth(tokenRes.json.token);
  const received = [];
  const channel = client.channel(`room:${topicRoomId}`, { config: { private: true } });
  channel.on("broadcast", { event: "room_changed" }, (message) => received.push(message.payload));
  const state = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve("TIMED_OUT_LOCAL"), 15000);
    channel.subscribe((s) => {
      if (s === "SUBSCRIBED" || s === "CHANNEL_ERROR" || s === "TIMED_OUT" || s === "CLOSED") { clearTimeout(timer); resolve(s); }
    });
  });
  const close = async () => { try { await client.removeChannel(channel); } catch { /* ignore */ } try { client.realtime.disconnect(); } catch { /* ignore */ } };
  return { state, received, close };
}

// The realtime capability lives 60 s (mintSupabaseRealtimeJwt ttlSeconds: 60). Like the browser client
// (src/lib/realtime/roomRealtime.ts), renew make-before-break: open a fresh channel with a new token, then
// retire the old one, never pushing a token into a joined channel. Hints from every slot are merged.
const RENEW_AFTER_MS = 40_000;
async function liveSubscriber(opts) {
  const received = [];
  const states = [];
  let current = await subscribe(opts);
  states.push(current.state);
  const pipe = (slot) => { const push = slot.received.push.bind(slot.received); slot.received.push = (...items) => { received.push(...items); return push(...items); }; };
  received.push(...current.received);
  pipe(current);
  let closed = false;
  let renewing = Promise.resolve();
  const timer = setInterval(() => {
    if (closed) return;
    renewing = renewing.then(async () => {
      if (closed) return;
      const next = await subscribe(opts);
      states.push(next.state);
      if (next.state !== "SUBSCRIBED") { await next.close(); return; }
      received.push(...next.received);
      pipe(next);
      const old = current;
      current = next;
      await old.close();
    }).catch(() => { states.push("RENEW_FAILED"); });
  }, RENEW_AFTER_MS);
  return {
    get state() { return states[0]; },
    states,
    received,
    close: async () => { closed = true; clearInterval(timer); await renewing; await current.close(); },
  };
}

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const out = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : null;
  const target = validateHostedEnv(process.env);
  assert.ok(fs.existsSync(path.join(R.REPO_ROOT, ".next/BUILD_ID")), "run `npm run build` first");
  const { Client } = require(path.join(R.REPO_ROOT, "node_modules/pg"));
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  const sensitiveSecrets = REQUIRED.map((k) => process.env[k]).filter((v) => v && v.length >= 8);
  const sensitive = new Set();
  const logs = [];
  const procs = [];
  const created = [];
  const report = {
    task: "CINE-028", check: "hosted-smoke (Stage B)", target, startedAt: new Date().toISOString(), node: process.version,
    headSha: process.env.GITHUB_SHA || null, runId: process.env.GITHUB_RUN_ID || null,
    nextBuildId: fs.readFileSync(path.join(R.REPO_ROOT, ".next/BUILD_ID"), "utf8").trim(),
    lease: "not_acquired", cleanup: { result: "NOT RUN" },
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cinematch-cine028-hosted-"));
  const lease = new Client({ ...pgConfig(process.env), application_name: "cine028-hosted-lease" });
  const admin = new Client({ ...pgConfig(process.env), application_name: "cine028-hosted-admin" });
  let capabilitySecret = "";
  try {
    await lease.connect();
    const lock = await lease.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired", [LEASE_KEY]);
    assert.equal(lock.rows[0].acquired, true, "LEASE_BUSY: another hosted run holds the staging window");
    report.lease = "held";
    await admin.connect();
    const baseline = (await admin.query("SELECT (SELECT count(*)::int FROM public.rooms) AS rooms, (SELECT count(*)::int FROM public.room_events WHERE NOT dispatched AND NOT poison) AS pending")).rows[0];
    assert.equal(baseline.rooms, 0, "TENANT_NOT_EMPTY: existing rooms have unknown ownership; refusing");
    report.baseline = baseline;
    const history = (await admin.query("SELECT name FROM supabase_migrations.schema_migrations ORDER BY version")).rows.map((r) => r.name);
    for (const m of ["001_create_room_schema", "002_guest_capability_sessions", "003_round_roster_freeze", "004_vote_operation_idempotency", "005_realtime_authorization", "cine021_006_cinematch_security_hardening"]) {
      assert.ok(history.includes(m), `MIGRATION_MISSING: ${m} (this harness never applies migrations)`);
    }
    report.migrationHistory = history;

    capabilitySecret = crypto.randomBytes(32).toString("hex");
    sensitiveSecrets.push(capabilitySecret);
    const preloadPath = path.join(tmp, "hermetic-tmdb.cjs");
    R.writeHermeticTmdbPreload(preloadPath, [`${PROJECT}.supabase.co`]);
    const [portA, portB] = [await freePort(), await freePort()];
    const origins = [`http://127.0.0.1:${portA}`, `http://127.0.0.1:${portB}`];
    const base = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP };
    const supa = {
      SUPABASE_PG_HOST: process.env.SUPABASE_PG_HOST, SUPABASE_PG_USER: process.env.SUPABASE_PG_USER, SUPABASE_PG_PASSWORD: process.env.SUPABASE_PG_PASSWORD,
      SUPABASE_PG_PORT: "5432", SUPABASE_URL, SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
    };
    const appEnv = {
      ...base, ...supa, NODE_ENV: "production", SUPABASE_JWT_SECRET: process.env.SUPABASE_JWT_SECRET,
      CINEMATCH_CAPABILITY_SECRET: capabilitySecret, CINEMATCH_ROOM_OBSERVABILITY: "1", TMDB_API_RAT: "synthetic-cine028-tmdb-rat",
      NEXT_PUBLIC_TMDB_POSTER_URL: "https://image.tmdb.org/t/p", NEXT_PUBLIC_IMAGE_BASE_URL: "https://image.tmdb.org/t/p",
      NODE_OPTIONS: `--require ${preloadPath}`, NEXT_TELEMETRY_DISABLED: "1",
    };
    for (const [label, port] of [["instance-a", portA], ["instance-b", portB]]) {
      procs.push(R.spawnLogged(label, process.execPath, [R.NEXT_BIN, "start", "-p", String(port), "-H", "127.0.0.1"], { ...appEnv, PORT: String(port) }, logs));
    }
    const workerEnv = { ...base, ...supa, NODE_ENV: "production", CINEMATCH_OUTBOX_POLL_MS: "500" };
    procs.push(R.spawnLogged("worker", process.execPath, [R.TSX_CLI, "--conditions=react-server", "scripts/realtime-worker.ts"], workerEnv, logs));
    await Promise.all(origins.map((o) => R.waitFor(async () => (await fetch(o + "/api/rooms/00000000-0000-4000-8000-000000000000", { signal: AbortSignal.timeout(5000) })).status < 500, { timeoutMs: 120000, label: `next start ${o}` })));
    await R.waitFor(() => logs.some((l) => l.label === "worker" && /Realtime outbox worker ready/.test(l.line)), { timeoutMs: 60000, label: "outbox worker" });
    report.topology = { appInstances: 2, appNodeEnv: "production", database: `staging ${target.pgEndpoint} (TLS verify)`, worker: "scripts/realtime-worker.ts (production)", provider: "Supabase Realtime (hosted)" };

    const outboxQuery = async (roomId) => {
      const row = (await admin.query("SELECT count(*) FILTER (WHERE NOT dispatched AND NOT poison)::int AS pending, count(*) FILTER (WHERE dispatched)::int AS dispatched, count(*) FILTER (WHERE poison)::int AS poison, coalesce(max(retry_count),0)::int AS \"maxRetry\" FROM public.room_events WHERE room_id = $1", [roomId])).rows[0];
      return row;
    };

    // ---------------------------------------- A + B. 2..5 players, real Realtime delivery, cross-room isolation
    // Every room also carries a "foreign" listener: a valid capability for the anchor room pointed at this
    // room's topic. It must never receive this room's hints while they are being delivered.
    const rooms = [];
    const isolation = [];
    // Anchor: a host-only room that stays in LOBBY; its live capability is the "foreign" listener.
    const anchorName = `Staging anchor ${crypto.randomBytes(2).toString("hex")}`;
    const anchorRes = await R.api(origins[0], "/api/rooms", { method: "POST", body: { displayName: anchorName } });
    assert.equal(anchorRes.status, 201, "create anchor room");
    created.push(anchorRes.json.room.roomId);
    sensitive.add(anchorRes.json.room.roomId); sensitive.add(anchorRes.json.room.code); sensitive.add(anchorName);
    const anchor = { origin: origins[0], roomId: anchorRes.json.room.roomId, cookie: R.cookieOf(anchorRes.res).header };
    for (const size of [2, 3, 4, 5]) {
      const label = `Staging ${size}p ${crypto.randomBytes(2).toString("hex")}`;
      const foreignFrom = anchor;
      const result = await playRoomWithSubscribers({ size, origins, label, sensitive, outboxQuery, publishableKey, created, foreignFrom });
      if (result.foreign) isolation.push(result.foreign);
      rooms.push(result);
      report.progress = rooms.map((r) => ({ size: r.size, finalVersion: r.finalVersion, hintsPerSubscriber: r.hintsPerSubscriber }));
    }
    report.twoInstance = { verdict: "PASS", rooms: rooms.map((r) => { const c = R.withoutRoomId(r); delete c.foreign; return c; }) };
    report.crossRoomIsolation = { verdict: "PASS", checks: isolation };

    // ---------------------------------------- C. read-only sweep dry-run against staging
    const sweep = spawnSync(process.execPath, [R.TSX_CLI, "--conditions=react-server", "scripts/room-lifecycle-sweep.ts", "--dry-run"], {
      cwd: R.REPO_ROOT, env: { ...base, ...supa, NODE_ENV: "production" }, encoding: "utf8", timeout: 120000,
    });
    const dryLine = `${sweep.stdout}\n${sweep.stderr}`.split(/\r?\n/).find((l) => l.includes("[CINEMATCH_ROOM_SWEEP] dry_run"));
    assert.equal(sweep.status, 0, "sweep dry-run exit 0");
    assert.ok(dryLine, "dry_run record emitted");
    const dry = JSON.parse(dryLine.slice(dryLine.indexOf("{")));
    assert.equal(dry.live, created.length, "dry-run sees exactly the rooms this run created as live");
    report.sweepDryRun = { verdict: "PASS", ...dry };

    // ---------------------------------------- D. observability & privacy
    const obsLines = logs.filter((l) => l.line.includes("[CINEMATCH_ROOM_OBS]"));
    const obs = obsLines.map((l) => JSON.parse(l.line.slice(l.line.indexOf("{"))));
    const allText = logs.map((l) => l.line).join("\n");
    const leaks = [...sensitive].filter((s) => obsLines.some((l) => l.line.includes(s)));
    report.observability = {
      verdict: leaks.length === 0 ? "PASS" : "FAIL", records: obs.length, piiLeaks: leaks.length,
      secretsInLogs: sensitiveSecrets.filter((s) => allText.includes(s)).length,
      serverErrors: obs.filter((r) => r.outcome === "server_error" || r.outcome === "exception").length,
    };
    assert.equal(report.observability.piiLeaks, 0, "OBS lines contain room IDs, codes or names");
    assert.equal(report.observability.secretsInLogs, 0, "a credential appeared in process logs");
    assert.equal(report.observability.serverErrors, 0, "5xx during hosted smoke");
    report.verdict = "PASS";
  } catch (error) {
    report.verdict = "FAIL";
    report.error = error instanceof Error ? error.message.slice(0, 1500) : String(error);
    report.lastLogLines = logs.slice(-30).map((l) => `${l.label}: ${l.line}`.slice(0, 300));
    process.exitCode = 1;
  } finally {
    for (const child of procs) R.killTree(child);
    await sleep(1500);
    // Retention-compliant cleanup of exactly the rooms this run created (migration 004 trigger allows
    // DELETE only for EXPIRED rooms whose expires_at has passed). Cascades remove dependent rows.
    try {
      if (created.length > 0) {
        await admin.query("UPDATE public.rooms SET status = 'EXPIRED', expires_at = now() - interval '1 second' WHERE id = ANY($1::uuid[])", [created]);
        await admin.query("DELETE FROM public.rooms WHERE id = ANY($1::uuid[])", [created]);
      }
      const left = (await admin.query("SELECT (SELECT count(*)::int FROM public.rooms) AS rooms, (SELECT count(*)::int FROM public.room_events) AS events, (SELECT count(*)::int FROM public.guest_capability_sessions) AS sessions")).rows[0];
      report.cleanup = { result: left.rooms === 0 && left.events === 0 && left.sessions === 0 ? "PASS" : "FAIL", createdRooms: created.length, remaining: left };
    } catch (error) {
      report.cleanup = { result: "FAIL", error: error instanceof Error ? error.name : "Error", createdRooms: created.length };
    }
    if (report.cleanup.result !== "PASS") { report.verdict = "FAIL"; process.exitCode = 1; }
    try { await admin.end(); } catch { /* ignore */ }
    try {
      if (report.lease === "held") {
        const unlock = await lease.query("SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS released", [LEASE_KEY]);
        report.lease = unlock.rows[0].released === true ? "released" : "unconfirmed";
      }
    } catch { report.lease = "unconfirmed"; }
    try { await lease.end(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
    report.finishedAt = new Date().toISOString();
  }
  let json = JSON.stringify(report, null, 2);
  for (const s of [...sensitive, ...created, ...sensitiveSecrets]) if (s && json.includes(s)) json = json.split(s).join("[redacted]");
  if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, json + "\n"); }
  const summary = JSON.parse(json);
  console.log(JSON.stringify({ verdict: summary.verdict, error: summary.error, twoInstance: summary.twoInstance?.verdict, crossRoomIsolation: summary.crossRoomIsolation?.verdict, sweepDryRun: summary.sweepDryRun?.verdict, observability: summary.observability?.verdict, cleanup: summary.cleanup?.result, lease: summary.lease }, null, 2));
  if (summary.verdict !== "PASS" && summary.lastLogLines) console.log(summary.lastLogLines.join("\n"));
}

/**
 * Creates the room, subscribes every member on the real provider, then plays it through the same
 * assertions as the Stage A rehearsal (cross-instance sessions, rejoin identity, negative controls,
 * idempotent replay, unanimous match only, no vote leak, identical replay on both instances).
 */
async function playRoomWithSubscribers({ size, origins, label, sensitive, outboxQuery, publishableKey, created, foreignFrom }) {
  const subscribers = [];
  let foreign = null;
  const onMember = async ({ roomId, host }) => {
    if (host) created.push(roomId); // recorded before anything else can fail, so cleanup always sees it
  };
  // Subscribe right before the first vote: every vote hint, including the final MATCHED version, is then
  // delivered while the capability is fresh, and the per-IP realtime-token budget (24/60 s) is respected.
  const beforeVotes = async ({ roomId, members }) => {
    if (foreignFrom) foreign = await liveSubscriber({ ...foreignFrom, topicRoomId: roomId, publishableKey });
    for (const m of members) {
      const sub = await liveSubscriber({ origin: m.origin, roomId, cookie: m.cookie, publishableKey });
      subscribers.push(sub);
      assert.equal(sub.state, "SUBSCRIBED", `private channel subscribe (${sub.state})`);
    }
  };
  let result;
  try {
    result = await R.playRoom({ size, origins, label, sensitive, outboxQuery, onMember, beforeVotes });
  } catch (error) {
    for (const s of subscribers) await s.close();
    if (foreign) await foreign.close();
    throw error;
  }
  try {
    await R.waitFor(async () => (await outboxQuery(result.roomId)).pending === 0, { timeoutMs: 60000, intervalMs: 500, label: "outbox drained to hosted Realtime" });
    try {
      await R.waitFor(() => subscribers.every((s) => s.received.some((p) => p && p.version === result.finalVersion)), { timeoutMs: 30000, intervalMs: 250, label: "final version delivered to every subscriber" });
    } catch (error) {
      const detail = subscribers.map((s) => ({ states: s.states, versions: s.received.map((p) => p && p.version) }));
      throw new Error(`${error.message}; room size ${size}, finalVersion ${result.finalVersion}, subscribers ${JSON.stringify(detail)}`);
    }
    for (const s of subscribers) {
      assert.ok(s.received.every((p) => p && Object.keys(p).sort().join() === "roomId,version" && p.roomId === result.roomId), "hint payload is {roomId, version} of this room only");
    }
    result.subscribers = subscribers.length;
    result.hintsPerSubscriber = subscribers.map((s) => s.received.length);
    result.outboxAfterDrain = await outboxQuery(result.roomId);
    assert.equal(result.outboxAfterDrain.poison, 0, "no poisoned hints on the real provider");
    if (foreign) {
      // The room's own subscribers already got every hint, so the foreign listener had the same window.
      assert.equal(foreign.received.length, 0, "cross-room broadcast leaked to another room's capability");
      result.foreign = { roomSize: size, foreignSubscribeState: foreign.state, foreignMessages: foreign.received.length };
    }
  } finally {
    for (const s of subscribers) await s.close();
    if (foreign) await foreign.close();
  }
  return result;
}

function selfTest() {
  const ok = {
    CINE028_STAGING_PROJECT: PROJECT, CINE028_EXCLUSIVE_WINDOW: "true",
    SUPABASE_PG_HOST: "aws-0-ap-northeast-2.pooler.supabase.com", SUPABASE_PG_USER: `postgres.${PROJECT}`,
    SUPABASE_PG_PASSWORD: "x".repeat(16), SUPABASE_SECRET_KEY: "x".repeat(16), SUPABASE_JWT_SECRET: "x".repeat(16), SUPABASE_PUBLISHABLE_KEY: "sb_publishable_x",
  };
  assert.deepEqual(validateHostedEnv(ok), { project: PROJECT, pgEndpoint: "session-pooler" });
  assert.deepEqual(validateHostedEnv({ ...ok, SUPABASE_PG_HOST: `db.${PROJECT}.supabase.co`, SUPABASE_PG_USER: "postgres" }).pgEndpoint, "direct");
  const bad = [
    [{ CINE028_STAGING_PROJECT: undefined }, /STAGING_CONSENT_REQUIRED/],
    [{ CINE028_STAGING_PROJECT: "otherproject" }, /STAGING_CONSENT_REQUIRED/],
    [{ CINE028_EXCLUSIVE_WINDOW: "false" }, /EXCLUSIVE_WINDOW_REQUIRED/],
    [{ DATABASE_URL: "postgresql://x@y/z" }, /FORBIDDEN_ENV: DATABASE_URL/],
    [{ CINEMATCH_ALLOW_LOCAL_SQLITE_IN_PROD: "true" }, /FORBIDDEN_ENV/],
    [{ CINEMATCH_ALLOW_LOCAL_REALTIME: "true" }, /FORBIDDEN_ENV/],
    [{ SUPABASE_SECRET_KEY: "" }, /MISSING_ENV: SUPABASE_SECRET_KEY/],
    [{ SUPABASE_PG_USER: "postgres.someotherref" }, /WRONG_TARGET/],
    [{ SUPABASE_PG_HOST: "db.someotherref.supabase.co", SUPABASE_PG_USER: "postgres" }, /WRONG_TARGET/],
    [{ SUPABASE_PG_HOST: "evil.example.com" }, /WRONG_TARGET/],
    [{ SUPABASE_PG_PORT: "6543" }, /WRONG_PORT/],
    [{ SUPABASE_PG_SSLMODE: "disable" }, /TLS_REQUIRED/],
    [{ SUPABASE_URL: "https://someotherref.supabase.co" }, /WRONG_TARGET: SUPABASE_URL/],
  ];
  for (const [patch, pattern] of bad) assert.throws(() => validateHostedEnv({ ...ok, ...patch }), pattern, JSON.stringify(patch));
  console.log(`CINE028_HOSTED_SMOKE_SELF_TEST_OK ${bad.length + 2} assertions`);
}

if (require.main === module) {
  if (process.argv.includes("--self-test")) {
    try { selfTest(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
  } else {
    main().catch((error) => {
      console.error("CINE-028 hosted smoke crashed:", error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
  }
}

module.exports = { validateHostedEnv, PROJECT };
