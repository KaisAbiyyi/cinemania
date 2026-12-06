/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
/**
 * CINE-028 Stage A — runtime rehearsal on a production `next build` with zero real secrets.
 *
 *   npm run build && node scripts/cine028/runtime-rehearsal.cjs [--out docs/artifacts/cine-028/runtime-rehearsal.json]
 *
 * Topology (mirrors production: stateless app instances + shared Postgres + one outbox worker):
 *   - disposable loopback PostgreSQL cluster, migrations 001 -> 006 applied
 *   - two separate `next start` processes (NODE_ENV=production) sharing that database
 *   - `scripts/realtime-worker.ts` dispatching the outbox to a local stub Realtime provider
 *   - hermetic 20-title TMDB preload; any other outbound request fails closed
 *
 * Scenarios:
 *   A. Two-instance state: 2, 3, 4 and 5 player rooms; create/join/start/vote alternate
 *      between instances; session cookies are honoured by the other instance; rejoin keeps the
 *      participant identity; partial quorum never matches; no vote leaks; MATCHED converges.
 *   B. Deliberate provider outage: stub Realtime goes away mid-session; every mutation still
 *      commits, both instances serve the same snapshot and replay versions; outbox keeps the
 *      hints pending without poisoning them; after recovery the worker drains them in order.
 *   C. Expired room cleanup: `npm run rooms:sweep` (dry-run, then real) expires and purges only
 *      eligible rooms and leaves live rooms untouched; second run is a no-op.
 *   D. Observability: every `[CINEMATCH_ROOM_OBS]` line is parsed; none carries a room ID, room
 *      code or display name; per-operation counts feed the alert thresholds in the runbook.
 * Output is non-PII (counts, statuses, booleans, timings).
 */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { startCluster, createDatabase, freePort } = require("./pg-cluster.cjs");

const REPO_ROOT = path.resolve(__dirname, "../..");
const UP = ["001_create_room_schema.sql", "002_guest_capability_sessions.sql", "003_round_roster_freeze.sql",
  "004_vote_operation_idempotency.sql", "005_realtime_authorization.sql", "006_cinematch_security_hardening.sql"];
const NEXT_BIN = path.join(REPO_ROOT, "node_modules/next/dist/bin/next");
const TSX_CLI = path.join(REPO_ROOT, "node_modules/tsx/dist/cli.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- stub Realtime provider
function createStubProvider(port) {
  const received = [];
  let server = null;
  const sockets = new Set();
  const handler = (req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const match = /^\/realtime\/v1\/api\/broadcast\/([^/]+)\/events\/room_changed\?private=true$/.exec(req.url || "");
      if (req.method !== "POST" || !match || !req.headers.apikey) {
        res.writeHead(400).end();
        return;
      }
      let payload = null;
      try { payload = JSON.parse(body); } catch { /* recorded as null */ }
      received.push({ topic: decodeURIComponent(match[1]), payload, at: Date.now() });
      res.writeHead(202, { "content-type": "application/json" }).end("{}");
    });
  };
  return {
    received,
    up() {
      return new Promise((resolve, reject) => {
        server = http.createServer(handler);
        server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolve());
      });
    },
    down() {
      return new Promise((resolve) => {
        if (!server) return resolve();
        for (const s of sockets) s.destroy();
        server.close(() => { server = null; resolve(); });
      });
    },
  };
}

// ---------------------------------------------------------------- hermetic TMDB preload
// 20 synthetic titles for every TMDB API call (the room deck needs 20); every other
// non-loopback HTTP(S) request fails closed, so the rehearsal cannot reach the internet.
// `allowHosts` (exact hostnames) is only used by the owner-gated hosted smoke to let the app reach the
// designated Supabase project; the local rehearsal passes nothing and stays loopback-only.
function writeHermeticTmdbPreload(filePath, allowHosts = []) {
  const results = Array.from({ length: 20 }, (_, i) => ({
    id: 928001 + i, title: `CINE028 Film ${i + 1}`, original_title: `CINE028 Film ${i + 1}`, poster_path: `/c028_${i + 1}.jpg`,
    backdrop_path: null, overview: `Synthetic title ${i + 1}`, release_date: "2026-01-15", vote_average: 7.5, vote_count: 100,
    adult: false, genre_ids: [18], original_language: "en", popularity: 10,
  }));
  const payload = JSON.stringify({ page: 1, total_pages: 1, total_results: 20, results });
  fs.writeFileSync(filePath, `"use strict";
const https = require("node:https"); const http = require("node:http"); const { PassThrough } = require("node:stream");
const PAYLOAD = ${JSON.stringify(payload)};
const ALLOW = new Set(${JSON.stringify(allowHosts.map((h) => String(h).toLowerCase()))});
function host(o) { if (typeof o === "string") return new URL(o).hostname; if (o instanceof URL) return o.hostname; return String((o && (o.hostname || o.host)) || "").replace(/:\\d+$/, "").replace(/^\\[|\\]$/g, ""); }
function loopback(o) { if (o && typeof o === "object" && !(o instanceof URL) && o.socketPath) return true; const h = host(o).toLowerCase(); return h === "127.0.0.1" || h === "localhost" || h === "::1"; }
function mock(cb) { const res = new PassThrough(); res.statusCode = 200; res.headers = { "content-type": "application/json" }; const req = new PassThrough();
  req.setTimeout = () => req; req.abort = () => {}; req.destroy = () => {}; process.nextTick(() => { if (typeof cb === "function") cb(res); req.emit("response", res); res.push(PAYLOAD); res.push(null); }); return req; }
const origHttps = https.request;
https.request = function (a, b, c) { const cb = typeof b === "function" ? b : c; if (host(a).toLowerCase() === "api.themoviedb.org") return mock(cb);
  if (!loopback(a) && !ALLOW.has(host(a).toLowerCase())) throw new Error("FAIL_CLOSED outbound https blocked"); return origHttps.apply(this, arguments); };
https.get = function (a, b, c) { const r = https.request(a, b, c); r.end(); return r; };
const origHttp = http.request;
http.request = function (a) { if (!loopback(a)) throw new Error("FAIL_CLOSED outbound http blocked"); return origHttp.apply(this, arguments); };
`, "utf8");
}

// ---------------------------------------------------------------- process helpers
function spawnLogged(label, command, args, env, sink) {
  const child = spawn(command, args, { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const onData = (chunk) => {
    for (const line of chunk.toString("utf8").split(/\r?\n/)) if (line.trim()) sink.push({ label, line });
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  return child;
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else child.kill("SIGTERM");
}

async function waitFor(fn, { timeoutMs, intervalMs = 250, label }) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// ---------------------------------------------------------------- HTTP client helpers
function cookieOf(res) {
  const raw = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  assert.ok(raw.length > 0, "expected Set-Cookie");
  return { header: raw.map((c) => c.split(";")[0]).join("; "), attributes: raw.map((c) => c.split(";").slice(1).map((a) => a.trim().split("=")[0].toLowerCase()).sort()) };
}

async function api(origin, pathname, { method = "GET", cookie, body } = {}) {
  const headers = {};
  if (method !== "GET") { headers.origin = origin; headers["content-type"] = "application/json"; }
  if (cookie) headers.cookie = cookie;
  const res = await fetch(origin + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { res, status: res.status, json };
}

// ---------------------------------------------------------------- scenario A / B core
// `onMember` (optional, used by the hosted smoke) runs once per member right after its cookie exists and
// before any vote, e.g. to open a live Realtime subscriber. The local rehearsal does not pass it.
// `beforeVotes` (optional) runs once after the deck is visible and right before the first vote, with the
// members' { origin, cookie } list.
async function playRoom({ size, origins, label, sensitive, outboxQuery, expectDispatchLive, onMember, beforeVotes }) {
  const [a, b] = origins;
  const result = { size, label };
  const create = await api(a, "/api/rooms", { method: "POST", body: { displayName: `${label} host` } });
  assert.equal(create.status, 201, `create ${label}`);
  const room = create.json.room;
  sensitive.add(room.roomId); sensitive.add(room.code); sensitive.add(`${label} host`);
  const hostCookie = cookieOf(create.res);
  result.cookieAttributes = hostCookie.attributes[0];
  const members = [{ cookie: hostCookie.header, origin: a, participantId: create.json.viewer.participantId }];
  if (onMember) await onMember({ roomId: room.roomId, origin: a, cookie: hostCookie.header, host: true });
  for (let i = 1; i < size; i++) {
    const origin = i % 2 ? b : a;
    const name = `${label} member ${i}`;
    sensitive.add(name);
    const join = await api(origin, "/api/rooms/join", { method: "POST", body: { code: room.code, displayName: name } });
    assert.equal(join.status, 200, `join ${label} #${i}`);
    members.push({ cookie: cookieOf(join.res).header, origin, participantId: join.json.viewer.participantId });
    if (onMember) await onMember({ roomId: room.roomId, origin, cookie: members[members.length - 1].cookie, host: false });
  }
  // Session cookie minted on one instance must authorize reads on the other instance.
  for (const m of members) {
    const other = m.origin === a ? b : a;
    const snap = await api(other, `/api/rooms/${room.roomId}`, { cookie: m.cookie });
    assert.equal(snap.status, 200, "cross-instance session read");
    assert.equal(snap.json.viewer.participantId, m.participantId, "cross-instance viewer identity");
  }
  result.crossInstanceSessionReads = members.length;
  // Reconnect / rejoin on the other instance keeps the same participant identity.
  const rejoiner = members[members.length - 1];
  const rejoinOrigin = rejoiner.origin === a ? b : a;
  const rejoin = await api(rejoinOrigin, "/api/rooms/join", { method: "POST", cookie: rejoiner.cookie, body: { code: room.code, displayName: `${label} member ${size - 1}` } });
  assert.equal(rejoin.status, 200, "rejoin on other instance");
  assert.equal(rejoin.json.viewer.participantId, rejoiner.participantId, "rejoin must keep identity");
  rejoiner.cookie = cookieOf(rejoin.res).header;
  rejoiner.origin = rejoinOrigin;
  result.rejoinKeptIdentity = true;
  const lobby = await api(a, `/api/rooms/${room.roomId}`, { cookie: members[0].cookie });
  assert.equal(lobby.json.room.participants.length, size, "rejoin must not add a participant");
  // Negative controls.
  const anonymous = await api(b, `/api/rooms/${room.roomId}`);
  assert.ok(anonymous.status === 401 || anonymous.status === 403, "anonymous snapshot denied");
  const memberStart = size > 1 ? await api(members[1].origin, `/api/rooms/${room.roomId}/start`, { method: "POST", cookie: members[1].cookie, body: {} }) : null;
  if (memberStart) assert.ok(memberStart.status >= 400 && memberStart.status < 500, "non-host start rejected");
  // Start on instance A, read deck on instance B.
  const start = await api(a, `/api/rooms/${room.roomId}/start`, { method: "POST", cookie: members[0].cookie, body: {} });
  assert.equal(start.status, 200, `start ${label}`);
  const last = members[size - 1];
  const snapshot = await api(last.origin, `/api/rooms/${room.roomId}`, { cookie: last.cookie });
  assert.equal(snapshot.json.room.status, "ACTIVE");
  assert.equal(snapshot.json.room.deck.length, 20, "20-title server deck");
  const candidate = snapshot.json.room.deck[0];
  if (beforeVotes) await beforeVotes({ roomId: room.roomId, members: members.map((m) => ({ origin: m.origin, cookie: m.cookie })) });
  let finalVersion = 0;
  for (const [i, m] of members.entries()) {
    const operationId = crypto.randomUUID();
    const body = { roundId: snapshot.json.room.currentRoundId, candidateId: candidate.candidateId, movieId: candidate.movieId, vote: "LIKE", operationId };
    const vote = await api(m.origin, `/api/rooms/${room.roomId}/votes`, { method: "POST", cookie: m.cookie, body });
    assert.equal(vote.status, 200, `vote ${label} #${i}`);
    finalVersion = vote.json.room.stateVersion;
    if (i === 0) {
      // Idempotent replay of the same operation on the OTHER instance.
      const other = m.origin === a ? b : a;
      const replay = await api(other, `/api/rooms/${room.roomId}/votes`, { method: "POST", cookie: m.cookie, body });
      assert.equal(replay.status, 200, "idempotent vote replay across instances");
      assert.equal(replay.json.room.stateVersion, finalVersion, "replay must not create a new version");
      result.idempotentReplayAcrossInstances = true;
    }
    if (i < size - 1) {
      for (const origin of [a, b]) {
        const hidden = await api(origin, `/api/rooms/${room.roomId}`, { cookie: last.cookie });
        assert.equal(hidden.json.room.status, "ACTIVE", "partial quorum must not match");
        // `last` has not voted yet, so any LIKE in its view would be another member's vote.
        assert.equal(JSON.stringify(hidden.json).includes('"LIKE"'), false, "another member's vote leaked");
      }
    }
  }
  for (const m of members) {
    for (const origin of [a, b]) {
      const final = await api(origin, `/api/rooms/${room.roomId}`, { cookie: m.cookie });
      assert.equal(final.json.room.status, "MATCHED", "MATCHED on both instances");
      assert.equal(final.json.room.stateVersion, finalVersion, "same version on both instances");
      assert.equal(final.json.room.matchedMovieId, candidate.movieId);
    }
  }
  // Replay endpoint (the client's degrade path) returns contiguous versions on both instances.
  const replayA = await api(a, `/api/rooms/${room.roomId}/events?since=0`, { cookie: members[0].cookie });
  const replayB = await api(b, `/api/rooms/${room.roomId}/events?since=0`, { cookie: members[0].cookie });
  assert.equal(replayA.status, 200);
  assert.deepEqual(replayA.json.events, replayB.json.events, "replay identical across instances");
  assert.ok(replayA.json.events.every((e) => Object.keys(e).join() === "version"), "replay exposes versions only");
  result.replayVersions = replayA.json.events.length;
  result.finalVersion = finalVersion;
  result.status = "MATCHED";
  result.roomId = room.roomId; // stripped before the report is written
  Object.defineProperty(result, "hostCookie", { value: members[0].cookie, enumerable: false });
  result.outboxAfterPlay = await outboxQuery(room.roomId);
  if (expectDispatchLive === false) assert.ok(result.outboxAfterPlay.pending > 0, "outage must leave hints pending");
  return result;
}

function withoutRoomId(result) {
  const copy = { ...result };
  delete copy.roomId; // room identifiers never go into the written report
  return copy;
}

// ---------------------------------------------------------------- main
async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const out = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : null;
  assert.ok(fs.existsSync(path.join(REPO_ROOT, ".next/BUILD_ID")), "run `npm run build` first (production build required)");
  const buildId = fs.readFileSync(path.join(REPO_ROOT, ".next/BUILD_ID"), "utf8").trim();
  const logs = [];
  const sensitive = new Set();
  const report = { task: "CINE-028", check: "runtime-rehearsal", startedAt: new Date().toISOString(), node: process.version, nextBuildId: buildId };
  const procs = [];
  let cluster;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cinematch-cine028-run-"));
  let stub = { down: async () => {} };
  try {
    cluster = await startCluster({ label: "cine028-run" });
    report.postgres = cluster.version;
    const db = createDatabase(cluster);
    for (const file of UP) cluster.psql(db, `BEGIN;\n${fs.readFileSync(path.join(REPO_ROOT, "src/db/migrations", file), "utf8")}\nCOMMIT;`);
    const databaseUrl = cluster.url(db);
    const capabilitySecret = crypto.randomBytes(32).toString("hex"); // synthetic, per-run, never persisted
    const stubPort = await freePort();
    stub = createStubProvider(stubPort);
    await stub.up();
    const preloadPath = path.join(tmp, "hermetic-tmdb.cjs");
    writeHermeticTmdbPreload(preloadPath);
    const [portA, portB] = [await freePort(), await freePort()];
    const origins = [`http://127.0.0.1:${portA}`, `http://127.0.0.1:${portB}`];
    const appEnv = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
      NODE_ENV: "production",
      DATABASE_URL: databaseUrl,
      CINEMATCH_CAPABILITY_SECRET: capabilitySecret,
      CINEMATCH_ROOM_OBSERVABILITY: "1",
      TMDB_API_RAT: "synthetic-cine028-tmdb-rat",
      NEXT_PUBLIC_TMDB_POSTER_URL: "https://image.tmdb.org/t/p",
      NEXT_PUBLIC_IMAGE_BASE_URL: "https://image.tmdb.org/t/p",
      NODE_OPTIONS: `--require ${preloadPath}`,
      NEXT_TELEMETRY_DISABLED: "1",
    };
    for (const [label, port] of [["instance-a", portA], ["instance-b", portB]]) {
      procs.push(spawnLogged(label, process.execPath, [NEXT_BIN, "start", "-p", String(port), "-H", "127.0.0.1"], { ...appEnv, PORT: String(port) }, logs));
    }
    const workerEnv = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      NODE_ENV: "test", // the publisher only accepts a loopback provider outside production
      CINEMATCH_ALLOW_LOCAL_REALTIME: "true",
      DATABASE_URL: databaseUrl,
      SUPABASE_URL: `http://127.0.0.1:${stubPort}`,
      SUPABASE_SECRET_KEY: "synthetic-cine028-provider-key",
      CINEMATCH_OUTBOX_POLL_MS: "200",
    };
    procs.push(spawnLogged("worker", process.execPath, [TSX_CLI, "--conditions=react-server", "scripts/realtime-worker.ts"], workerEnv, logs));
    await Promise.all(origins.map((o) => waitFor(async () => (await fetch(o + "/api/rooms/00000000-0000-4000-8000-000000000000", { signal: AbortSignal.timeout(5000) })).status < 500, { timeoutMs: 120000, label: `next start ${o}` })));
    await waitFor(() => logs.some((l) => l.label === "worker" && /Realtime outbox worker ready/.test(l.line)), { timeoutMs: 60000, label: "outbox worker" });
    report.topology = { appInstances: 2, appNodeEnv: "production", sharedDatabase: true, worker: "scripts/realtime-worker.ts", provider: "local stub (loopback)" };

    const outboxQuery = async (roomId) => {
      const row = cluster.psql(db, `SELECT count(*) FILTER (WHERE NOT dispatched AND NOT poison) || ',' || count(*) FILTER (WHERE dispatched) || ',' || count(*) FILTER (WHERE poison) || ',' || coalesce(max(retry_count),0) FROM room_events WHERE room_id = '${roomId}';`);
      const [pending, dispatched, poison, maxRetry] = row.split(",").map(Number);
      return { pending, dispatched, poison, maxRetry };
    };
    const totalOutbox = async () => {
      const row = cluster.psql(db, `SELECT count(*) FILTER (WHERE NOT dispatched AND NOT poison) || ',' || count(*) FILTER (WHERE poison) || ',' || coalesce(extract(epoch FROM now() - min(created_at) FILTER (WHERE NOT dispatched AND NOT poison))::int, 0) FROM room_events;`);
      const [pending, poison, oldestPendingSeconds] = row.split(",").map(Number);
      return { pending, poison, oldestPendingSeconds };
    };

    // ------------------------------------------------ A. two-instance state, 2..5 players
    const rooms = [];
    for (const size of [2, 3, 4, 5]) rooms.push(await playRoom({ size, origins, label: `Synthetic ${size}p`, sensitive, outboxQuery }));
    await waitFor(async () => (await totalOutbox()).pending === 0, { timeoutMs: 60000, label: "outbox drained (live provider)" });
    const liveOutbox = await totalOutbox();
    const liveHints = stub.received.length;
    for (const r of rooms) {
      const hints = stub.received.filter((h) => h.topic === `room:${r.roomId}`).map((h) => h.payload);
      assert.ok(hints.every((p) => p && Object.keys(p).sort().join() === "roomId,version"), "hint payload is {roomId, version} only");
      const versions = hints.map((p) => p.version);
      assert.deepEqual([...versions].sort((x, y) => x - y), versions, "hints delivered in version order");
      assert.ok(versions.includes(r.finalVersion), "final version hinted");
      r.hintsDelivered = hints.length;
      r.outboxAfterDrain = await outboxQuery(r.roomId);
    }
    report.twoInstance = { verdict: "PASS", rooms: rooms.map(withoutRoomId), outboxAfterDrain: liveOutbox, providerHintsReceived: liveHints };

    // ------------------------------------------------ B. deliberate provider outage
    await stub.down();
    const outageStartedAt = Date.now();
    const before = stub.received.length;
    const outageRoom = await playRoom({ size: 3, origins, label: "Synthetic outage", sensitive, outboxQuery, expectDispatchLive: false });
    await sleep(3000); // let the worker hit the dead provider a few times
    const during = await outboxQuery(outageRoom.roomId);
    assert.ok(during.pending > 0, "hints stay pending while provider is down");
    assert.equal(during.poison, 0, "transport outage must never poison hints");
    assert.ok(during.maxRetry >= 1, "worker retried against the dead provider");
    assert.equal(stub.received.length, before, "nothing delivered during outage");
    const outageSignal = logs.some((l) => l.label === "worker" && /CINEMATCH_REALTIME_UNAVAILABLE|durable retry remains pending/.test(l.line));
    assert.ok(outageSignal, "worker must emit an actionable outage log");
    const outageMs = Date.now() - outageStartedAt;
    await stub.up();
    const recoveryStartedAt = Date.now();
    await waitFor(async () => (await outboxQuery(outageRoom.roomId)).pending === 0, { timeoutMs: 120000, intervalMs: 500, label: "outbox drained after recovery" });
    const recoveryMs = Date.now() - recoveryStartedAt;
    const after = await outboxQuery(outageRoom.roomId);
    const outageHints = stub.received.filter((h) => h.topic === `room:${outageRoom.roomId}`).map((h) => h.payload.version);
    assert.deepEqual([...outageHints].sort((x, y) => x - y), outageHints, "recovered hints in version order");
    assert.ok(outageHints.includes(outageRoom.finalVersion), "final outage version delivered after recovery");
    assert.equal(after.poison, 0);
    const outageRest = withoutRoomId(outageRoom);
    report.providerOutage = {
      verdict: "PASS", room: outageRest, outageMs, outboxDuringOutage: during, outboxAfterRecovery: after,
      recoveryMs, hintsDeliveredAfterRecovery: outageHints.length, actionableOutageLogSeen: outageSignal,
      mutationsDuringOutage: "all committed (HTTP 200) and both instances served identical MATCHED snapshots and replay versions",
    };

    // ------------------------------------------------ C. expired room cleanup
    const ids = { expirable: crypto.randomUUID(), alreadyExpired: crypto.randomUUID(), recentActivity: crypto.randomUUID() };
    const p = () => crypto.randomUUID();
    cluster.psql(db, `
      INSERT INTO rooms (id, code, status, last_activity_at, expires_at) VALUES
        ('${ids.expirable}', 'EXP001', 'LOBBY', now() - interval '2 days', now() - interval '1 hour'),
        ('${ids.alreadyExpired}', 'EXP002', 'EXPIRED', now() - interval '3 days', now() - interval '2 days'),
        ('${ids.recentActivity}', 'EXP003', 'LOBBY', now() - interval '5 minutes', now() - interval '1 minute');
      INSERT INTO room_participants (room_id, participant_id, display_name, role) VALUES
        ('${ids.expirable}', '${p()}', 'Synthetic sweep A', 'HOST'), ('${ids.alreadyExpired}', '${p()}', 'Synthetic sweep B', 'HOST'), ('${ids.recentActivity}', '${p()}', 'Synthetic sweep C', 'HOST');
      INSERT INTO room_events (room_id, version, event_type, payload, dispatched) VALUES
        ('${ids.expirable}', 1, 'ROOM_CREATED', '{}', true), ('${ids.alreadyExpired}', 1, 'ROOM_CREATED', '{}', true);`);
    const liveBefore = cluster.psql(db, `SELECT count(*) FROM rooms WHERE status <> 'EXPIRED' AND id NOT IN ('${ids.expirable}','${ids.recentActivity}');`);
    const sweepEnv = { ...workerEnv, NODE_ENV: "production" };
    delete sweepEnv.SUPABASE_URL; delete sweepEnv.SUPABASE_SECRET_KEY; delete sweepEnv.CINEMATCH_ALLOW_LOCAL_REALTIME;
    const runSweep = (extra) => {
      const res = spawnSync(process.execPath, [TSX_CLI, "--conditions=react-server", "scripts/room-lifecycle-sweep.ts", ...extra], { cwd: REPO_ROOT, env: sweepEnv, encoding: "utf8", timeout: 120000 });
      const lines = `${res.stdout}\n${res.stderr}`.split(/\r?\n/).filter((l) => l.includes("[CINEMATCH_ROOM_SWEEP]"));
      const parsed = lines.map((l) => { const m = /\] (\w+) (\{.*\})$/.exec(l); return m ? { tag: m[1], ...JSON.parse(m[2]) } : { raw: l }; });
      return { exit: res.status, lines: parsed, raw: lines };
    };
    const dry = runSweep(["--dry-run"]);
    assert.equal(dry.exit, 0, "dry-run exit 0");
    const dryRec = dry.lines.find((l) => l.tag === "dry_run");
    assert.ok(dryRec.expirable >= 1 && dryRec.purgeable >= 1, "dry-run sees eligible rooms");
    assert.equal(cluster.psql(db, `SELECT count(*) FROM rooms WHERE id IN ('${ids.expirable}','${ids.alreadyExpired}');`), "2", "dry-run must not write");
    const first = runSweep([]);
    assert.equal(first.exit, 0, "sweep exit 0");
    const firstRec = first.lines.find((l) => l.tag === "sweep");
    const remaining = cluster.psql(db, `SELECT coalesce(string_agg(code, ',' ORDER BY code), '') FROM rooms WHERE id IN ('${ids.expirable}','${ids.alreadyExpired}','${ids.recentActivity}');`);
    const orphanParticipants = cluster.psql(db, `SELECT count(*) FROM room_participants WHERE room_id IN ('${ids.expirable}','${ids.alreadyExpired}');`);
    const orphanEvents = cluster.psql(db, `SELECT count(*) FROM room_events WHERE room_id IN ('${ids.expirable}','${ids.alreadyExpired}');`);
    const liveAfter = cluster.psql(db, `SELECT count(*) FROM rooms WHERE status <> 'EXPIRED' AND id NOT IN ('${ids.expirable}','${ids.recentActivity}');`);
    assert.equal(remaining, "EXP003", "only the recently active room survives");
    assert.equal(orphanParticipants, "0"); assert.equal(orphanEvents, "0");
    assert.equal(liveAfter, liveBefore, "live rooms untouched");
    // Live rooms remain fully served by the app after the sweep.
    const stillMatched = await api(origins[1], `/api/rooms/${rooms[3].roomId}`, { cookie: rooms[3].hostCookie });
    assert.equal(stillMatched.status, 200, "live room still readable after sweep");
    assert.equal(stillMatched.json.room.status, "MATCHED", "live room state untouched by sweep");
    const second = runSweep([]);
    const secondRec = second.lines.find((l) => l.tag === "sweep");
    assert.equal(secondRec.expired + secondRec.purged, 0, "second sweep is a no-op");
    const badArgs = runSweep(["--loop-ms", "5"]);
    assert.notEqual(badArgs.exit, 0, "invalid flags fail closed");
    const sweepLog = [...dry.raw, ...first.raw, ...second.raw].join("\n");
    for (const id of Object.values(ids)) assert.equal(sweepLog.includes(id), false, "sweep log must not contain room IDs");
    report.expiredCleanup = { verdict: "PASS", dryRun: dryRec, firstSweep: firstRec, secondSweep: secondRec, survivors: ["recently-active room past expires_at"], cascadeOrphans: { participants: 0, events: 0 }, liveRoomsBefore: Number(liveBefore), liveRoomsAfter: Number(liveAfter), invalidFlagExit: badArgs.exit };

    // ------------------------------------------------ D. observability & privacy
    const obs = logs.filter((l) => l.label.startsWith("instance") && l.line.includes("[CINEMATCH_ROOM_OBS]"))
      .map((l) => JSON.parse(l.line.slice(l.line.indexOf("{"))));
    const obsText = logs.filter((l) => l.line.includes("[CINEMATCH_ROOM_OBS]")).map((l) => l.line).join("\n");
    const leaks = [...sensitive].filter((s) => obsText.includes(s));
    assert.deepEqual(leaks, [], "observability lines must not contain room IDs, codes or display names");
    const byOp = {};
    for (const r of obs) {
      byOp[r.op] ??= { count: 0, ok: 0, client_error: 0, server_error: 0, exception: 0, maxMs: 0 };
      byOp[r.op].count++; byOp[r.op][r.outcome]++; byOp[r.op].maxMs = Math.max(byOp[r.op].maxMs, r.ms);
    }
    const allLogText = logs.map((l) => l.line).join("\n");
    report.observability = {
      verdict: "PASS", records: obs.length, byOperation: byOp, piiLeaks: leaks.length,
      fieldsSeen: [...new Set(obs.flatMap((r) => Object.keys(r)))].sort(),
      capabilitySecretInLogs: allLogText.includes(capabilitySecret),
      serverErrors: obs.filter((r) => r.outcome === "server_error" || r.outcome === "exception").length,
    };
    assert.equal(report.observability.capabilitySecretInLogs, false);
    assert.equal(report.observability.serverErrors, 0, "no 5xx during rehearsal");
    report.verdict = "PASS";
  } catch (error) {
    report.verdict = "FAIL";
    report.error = error instanceof Error ? error.message.slice(0, 2000) : String(error);
    report.lastLogLines = logs.slice(-40).map((l) => `${l.label}: ${l.line}`.slice(0, 400));
    process.exitCode = 1;
  } finally {
    for (const child of procs) killTree(child);
    await stub.down();
    await sleep(1000);
    if (cluster) report.disposableClusterRemoved = cluster.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
    report.finishedAt = new Date().toISOString();
  }
  // Final privacy gate over the written report itself.
  let json = JSON.stringify(report, null, 2);
  for (const s of sensitive) if (json.includes(s)) json = json.split(s).join("[redacted]");
  if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, json + "\n"); }
  console.log(JSON.stringify({ verdict: report.verdict, error: report.error, twoInstance: report.twoInstance?.verdict, providerOutage: report.providerOutage?.verdict, expiredCleanup: report.expiredCleanup?.verdict, observability: report.observability?.verdict, disposableClusterRemoved: report.disposableClusterRemoved }, null, 2));
  if (report.verdict !== "PASS" && report.lastLogLines) console.log(report.lastLogLines.join("\n"));
}

module.exports = { writeHermeticTmdbPreload, spawnLogged, killTree, waitFor, cookieOf, api, playRoom, withoutRoomId, NEXT_BIN, TSX_CLI, REPO_ROOT };

if (require.main === module) {
  main().catch((error) => {
    console.error("CINE-028 runtime rehearsal crashed:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
