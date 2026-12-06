/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
/**
 * Real Two-Instance Next.js + Local Docker Supabase Realtime Qualification Suite.
 *
 * Tests an explicit exact app commit (default current HEAD). CINE-018 extends
 * the merged GH-52 controls with real browsers and independent outbox workers.
 */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "../..");
const { Client } = require(path.resolve(__dirname, "../../scripts/local-supabase/node_modules/pg"));
const { createClient } = require(path.resolve(__dirname, "../../scripts/local-supabase/node_modules/@supabase/supabase-js"));
const { assertLocalStack } = require("../../scripts/local-supabase/runtime.cjs");
const { validateCommit, assertNoCloudTargetEnv } = require("../../scripts/local-supabase/safety.cjs");
const { parseEnvFile, STACK_ENV_PATH } = require("../../scripts/local-supabase/generate-env.cjs");
const { loadHostedStaging, assertEmptyHostedApplication } = require("../hosted-supabase/environment.cjs");
const { createOutboxMetricsCollector } = require("../../scripts/cine026/outbox-metrics.cjs");

const DEFAULT_APP_COMMIT = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const PORT_1 = 3101;
const PORT_2 = 3102;

function getFlagValue(args, name) {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return null;
  return args[idx + 1];
}

function extractCookieHeader(response) {
  const raw = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
  assert(raw.length > 0, "Expected Set-Cookie header");
  return raw.map((entry) => entry.split(";")[0]).join("; ");
}

function writeHermeticTmdbPreload(filePath, hostedHostname = "") {
  const movies = Array.from({ length: 20 }, (_, i) => ({
    id: 910001 + i,
    title: `GH52 Local Film ${i + 1}`,
    original_title: `GH52 Local Film ${i + 1}`,
    poster_path: `/gh52_${i + 1}.jpg`,
    overview: `Synthetic local qualification title ${i + 1}`,
    release_date: "2026-01-15",
    vote_average: 7.8,
    adult: false,
  }));
  const payload = JSON.stringify({ page: 1, total_pages: 1, total_results: 20, results: movies });

  const script = `/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const https = require("node:https");
const http = require("node:http");
const { PassThrough } = require("node:stream");
const PAYLOAD = ${JSON.stringify(payload)};
const HOSTED_STAGING = ${JSON.stringify(hostedHostname)};
function mockDiscover(cb) {
  const res = new PassThrough();
  res.statusCode = 200;
  res.headers = { "content-type": "application/json" };
  const req = new PassThrough();
  req.setTimeout = () => req;
  req.abort = () => {};
  req.destroy = () => {};
  process.nextTick(() => {
    if (typeof cb === "function") cb(res);
    req.emit("response", res);
    res.push(PAYLOAD);
    res.push(null);
  });
  return req;
}
function getTargetHost(options) {
  if (typeof options === "string") return new URL(options).hostname.toLowerCase();
  if (options instanceof URL) return options.hostname.toLowerCase();
  const raw = String(options?.hostname || options?.host || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end !== -1 ? raw.slice(1, end) : raw;
  }
  return raw.replace(/:\d+$/, "");
}
function isTmdbTarget(options) {
  return getTargetHost(options) === "api.themoviedb.org";
}
function isLoopbackOrSocket(options) {
  if (options && typeof options === "object" && !(options instanceof URL) && options.socketPath && !options.hostname && !options.host) {
    return true;
  }
  const host = getTargetHost(options);
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}
const origHttpsReq = https.request;
https.request = function(urlOrOpts, optsOrCb, maybeCb) {
  const opts = typeof urlOrOpts === "string" || urlOrOpts instanceof URL ? urlOrOpts : urlOrOpts;
  const cb = typeof optsOrCb === "function" ? optsOrCb : maybeCb;
  if (isTmdbTarget(opts)) return mockDiscover(cb);
  if (!isLoopbackOrSocket(opts) && (!HOSTED_STAGING || getTargetHost(opts) !== HOSTED_STAGING)) throw new Error("FAIL_CLOSED outbound https blocked: " + getTargetHost(opts));
  return origHttpsReq.apply(this, arguments);
};
https.get = function(urlOrOpts, optsOrCb, maybeCb) {
  const req = https.request(urlOrOpts, optsOrCb, maybeCb);
  req.end();
  return req;
};
const origHttpReq = http.request;
http.request = function(urlOrOpts) {
  const opts = typeof urlOrOpts === "string" || urlOrOpts instanceof URL ? urlOrOpts : urlOrOpts;
  if (!isLoopbackOrSocket(opts)) throw new Error("FAIL_CLOSED outbound http blocked: " + getTargetHost(opts));
  return origHttpReq.apply(this, arguments);
};
`;
  fs.writeFileSync(filePath, script, "utf8");
}

async function waitForServer(origin, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/api/rooms/00000000-0000-4000-8000-000000000000`, {
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 401 || res.status === 404 || res.status === 400) return;
    } catch {
      // keep polling until deadline
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for Next.js instance at ${origin}`);
}

// `next dev` compiles a route on its first request and the database pool connects lazily, so a freshly restarted
// instance can need several seconds for its first real mutation. waitForServer() only exercises GET /api/rooms/<random
// uuid> without a cookie, which warms neither the filters route nor the pool. This issues two requests that never write:
//   1. PATCH .../filters with the correct Origin but no capability cookie, which is rejected before any database access
//      (so it compiles and loads the route without committing a version or an event);
//   2. an authenticated GET of the room, which opens the first pooled connection through the same actor lookup.
// Deadlines are generous on purpose: this measures the cold cost, it must not be capped by the 5 s hint wait.
async function warmRestartedInstance({ origin, roomId, cookie }) {
  const timed = async (url, init) => {
    const startedAt = performance.now();
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(60000) });
    await res.arrayBuffer();
    return { status: res.status, ms: Math.round(performance.now() - startedAt) };
  };
  const route = await timed(`${origin}/api/rooms/${roomId}/filters`, {
    method: "PATCH",
    headers: { origin, "content-type": "application/json" },
    body: "{}",
  });
  assert.ok(route.status >= 400 && route.status < 500, `Warm-up PATCH without a capability must be rejected, got ${route.status}`);
  const read = await timed(`${origin}/api/rooms/${roomId}`, { headers: { cookie } });
  assert.equal(read.status, 200, "Warm-up authenticated GET must succeed");
  return { routeStatus: route.status, routeMs: route.ms, readStatus: read.status, readMs: read.ms };
}

function forwardLines(stream, onLine, onChunk) {
  let buffer = "";
  stream.on("data", (chunk) => {
    const text = chunk.toString();
    onChunk(text);
    if (!onLine) return;
    buffer += text;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      onLine(buffer.slice(0, newline).replace(/\r$/, ""));
      buffer = buffer.slice(newline + 1);
    }
  });
  stream.on("end", () => {
    if (onLine && buffer.length > 0) {
      onLine(buffer.replace(/\r$/, ""));
      buffer = "";
    }
  });
}

function spawnNextInstance({ cwd, port, env, onLine }) {
  const nextBin = path.join(cwd, "node_modules", "next", "dist", "bin", "next");
  const parentGuard = path.join(__dirname, "next-dev-parent-guard.cjs");
  const child = spawn(process.execPath, ["--require", parentGuard, nextBin, "dev", "--turbopack", "-p", String(port), "-H", "127.0.0.1"], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise(resolve => child.once("close", () => resolve(true)));
  let logs = "";
  forwardLines(child.stdout, onLine, (text) => { logs = (logs + text).slice(-4000); });
  forwardLines(child.stderr, onLine, (text) => { logs = (logs + text).slice(-4000); });
  return { child, closed, getLogs: () => logs };
}

async function stopChild(proc) {
  if (!proc) return;
  const { child, closed } = proc;
  const running = !child.killed && child.exitCode === null && child.signalCode === null;
  if (!running && !closed) return;

  const finished = closed ?? new Promise(resolve => child.once("exit", () => resolve(true)));
  let timer;
  try {
    if (running) child.kill("SIGKILL");
    return await Promise.race([
      finished,
      new Promise(resolve => { timer = setTimeout(() => resolve(false), closed ? 3000 : 2000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function spawnWorker({ cwd, env, onLine }) {
  const child = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", "scripts/realtime-worker.ts"], {
    cwd, env: { ...env, CINEMATCH_OUTBOX_POLL_MS: "100" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  forwardLines(child.stdout, onLine, (text) => { logs = (logs + text).slice(-2000); });
  forwardLines(child.stderr, onLine, (text) => { logs = (logs + text).slice(-2000); });
  return { child, getLogs: () => logs };
}

async function waitForWorker(proc) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (proc.getLogs().includes("Realtime outbox worker ready")) return;
    assert.equal(proc.child.exitCode, null, `Worker exited before readiness. Redacted startup logs: ${proc.getLogs()}`);
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error("Worker readiness timed out");
}

async function waitForAcknowledgement(db, roomId, version) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const check = await db.query("SELECT dispatched FROM public.room_events WHERE room_id=$1 AND version=$2", [roomId, version]);
    if (check.rows[0]?.dispatched) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error("Worker database acknowledgement timed out");
}

async function crashAfterAuthorityCommit({ cwd, env, roomId, actorParticipantId, sortBy }) {
  // This child runs the actual authority transaction, reports COMMIT, then is
  // killed before it can invoke any publication path. No synthetic event INSERT.
  const faultPath = path.join(cwd, "cine018-commit-fault.ts");
  fs.writeFileSync(faultPath, `
    import { Pool } from "pg";
    import { PostgresRoomAuthorityStore, resolvePostgresPoolConfig } from "./src/lib/server/room/roomStore";
    (async () => {
      const pool = new Pool(resolvePostgresPoolConfig()!.poolConfig);
      const store = new PostgresRoomAuthorityStore(pool);
      const result = await store.updateRoomDeckFilterWithSession({
        roomId: process.env.CINE018_FAULT_ROOM!, actorParticipantId: process.env.CINE018_FAULT_ACTOR!,
        deckFilter: { sort_by: process.env.CINE018_FAULT_SORT! } as never,
      });
      process.send?.({ committedVersion: result.room.state_version });
      setInterval(() => {}, 1000);
    })().catch(() => process.exit(1));`, "utf8");
  const child = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", faultPath], {
    cwd, env: { ...env, CINE018_FAULT_ROOM: roomId, CINE018_FAULT_ACTOR: actorParticipantId, CINE018_FAULT_SORT: sortBy },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Authority commit fault timed out")), 15000);
      child.once("message", msg => { clearTimeout(timer); resolve(msg.committedVersion); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error("Authority committer exited before COMMIT receipt")); });
    });
  } finally { await stopChild({ child }); }
}

async function attachBrowserProbe(browser, { origin, cookie, roomId, supabaseUrl, anonKey, bundlePath }) {
  const context = await browser.newContext();
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    return url.hostname === "127.0.0.1" || (url.protocol === "https:" && url.origin === supabaseUrl) ? route.continue() : route.abort();
  });
  await context.addCookies(cookie.split("; ").map(item => {
    const split = item.indexOf("=");
    return { name: item.slice(0, split), value: item.slice(split + 1), url: origin };
  }));
  const page = await context.newPage();
  await page.goto(origin + "/__cine018_browser_probe__");
  await page.addScriptTag({ path: bundlePath });
  await page.evaluate(async config => {
    globalThis.cineSnapshots = [];
    globalThis.cineSnapshotLoads = 0;
    globalThis.stopCineProbe = await globalThis.CineRealtime.startRoomRealtime({
      ...config, fetcher: async (input, init) => {
        const result = await fetch(input, init);
        if (String(input).endsWith(config.roomId)) globalThis.cineSnapshotLoads++;
        return result;
      }, onSnapshot: snapshot => {
        globalThis.cineSnapshots.push(snapshot);
        document.body.textContent = snapshot.room.status;
      },
    });
  }, { roomId, supabaseUrl, publishableKey: anonKey });
  return { page, async stop() { await page.evaluate(() => globalThis.stopCineProbe()); await context.close(); } };
}

async function qualifyGroup(size, { origin1, origin2, supabaseUrl, anonKey, createdRoomIds, wsClients }) {
  const create = await fetch(`${origin1}/api/rooms`, { method: "POST", headers: { origin: origin1, "content-type": "application/json" },
    body: JSON.stringify({ displayName: `Synthetic group ${size} host` }) });
  assert.equal(create.status, 201);
  const room = (await create.json()).room;
  createdRoomIds.push(room.roomId);
  const members = [{ cookie: extractCookieHeader(create), origin: origin1 }];
  for (let i = 1; i < size; i++) {
    const origin = i % 2 ? origin2 : origin1;
    const join = await fetch(`${origin}/api/rooms/join`, { method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ code: room.code, displayName: `Synthetic member ${i}` }) });
    assert.equal(join.status, 200);
    members.push({ cookie: extractCookieHeader(join), origin });
  }
  const channels = [];
  for (const member of members) {
    const ws = await connectRoomWs({ supabaseUrl, anonKey, origin: member.origin, cookie: member.cookie, roomId: room.roomId });
    channels.push(ws); wsClients.push(ws.client);
  }
  const start = await fetch(`${origin1}/api/rooms/${room.roomId}/start`, { method: "POST",
    headers: { origin: origin1, cookie: members[0].cookie, "content-type": "application/json" }, body: "{}" });
  assert.equal(start.status, 200);
  const last = members[size - 1];
  const snapshot = await (await fetch(`${last.origin}/api/rooms/${room.roomId}`, { headers: { cookie: last.cookie } })).json();
  assert.equal(snapshot.room.deck.length, 20);
  const candidate = snapshot.room.deck[0];
  let finalVersion;
  for (const [i, member] of members.entries()) {
    const vote = await fetch(`${member.origin}/api/rooms/${room.roomId}/votes`, { method: "POST",
      headers: { origin: member.origin, cookie: member.cookie, "content-type": "application/json" },
      body: JSON.stringify({ roundId: snapshot.room.currentRoundId, candidateId: candidate.candidateId,
        movieId: candidate.movieId, vote: "LIKE", operationId: crypto.randomUUID() }) });
    assert.equal(vote.status, 200);
    finalVersion = (await vote.json()).room.stateVersion;
    await Promise.all(channels.map(ws => ws.waitForVersion(finalVersion)));
    if (i < size - 1) {
      const hidden = await (await fetch(`${last.origin}/api/rooms/${room.roomId}`, { headers: { cookie: last.cookie } })).json();
      assert.equal(hidden.room.status, "ACTIVE", "Partial quorum must not match");
      assert.equal(JSON.stringify(hidden).includes('"LIKE"'), false, "Another member's vote leaked");
    }
  }
  for (const [i, member] of members.entries()) {
    const final = await (await fetch(`${member.origin}/api/rooms/${room.roomId}`, { headers: { cookie: member.cookie } })).json();
    assert.equal(final.room.status, "MATCHED");
    assert.equal(final.room.stateVersion, finalVersion);
    assert.equal(final.room.matchedMovieId, candidate.movieId);
    for (const hint of channels[i].hints) assert.deepEqual(Object.keys(hint.payload).sort(), ["roomId", "version"]);
    await channels[i].client.removeAllChannels();
    await channels[i].client.realtime.disconnect();
  }
}

async function connectRoomWs({ supabaseUrl, anonKey, origin, roomId, cookie }) {
  async function requestToken() {
  const tokenRes = await fetch(`${origin}/api/rooms/${roomId}/realtime-token`, {
    method: "POST",
    headers: { origin, cookie, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(tokenRes.status, 200, `realtime-token expected 200, got ${tokenRes.status}`);
  const { token } = await tokenRes.json();
  assert.equal(typeof token, "string");
  return token;
  }

  const client = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  await client.realtime.setAuth(await requestToken());
  const hints = [];
  const listeners = new Set();
  const channel = client.channel(`room:${roomId}`, { config: { private: true } });
  channel.on("broadcast", { event: "room_changed" }, (msg) => {
    hints.push({ payload: msg.payload, receivedAtMs: performance.now() });
    for (const fn of listeners) fn(msg.payload);
  });

  const status = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve("TIMEOUT"), 8000);
    channel.subscribe((s) => {
      if (s === "SUBSCRIBED" || s === "CHANNEL_ERROR" || s === "TIMED_OUT") {
        clearTimeout(timer);
        resolve(s);
      }
    });
  });
  assert.equal(status, "SUBSCRIBED", `Expected private WS SUBSCRIBED, got ${status}`);

  function waitForVersion(version, timeoutMs = 12000) {
    if (hints.some((h) => h.payload?.version === version)) {
      return Promise.resolve(hints.find((h) => h.payload?.version === version));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(onMsg);
        reject(new Error(`Timed out waiting for WS version ${version}; saw [${hints.map((h) => h.payload?.version).join(",")}]`));
      }, timeoutMs);
      function onMsg(payload) {
        if (payload?.version === version) {
          clearTimeout(timer);
          listeners.delete(onMsg);
          resolve(hints.find((h) => h.payload?.version === version));
        }
      }
      listeners.add(onMsg);
    });
  }

  const refreshAuth = async () => client.realtime.setAuth(await requestToken());
  // Mirror the product client (src/lib/realtime/roomRealtime.ts): the 60s room JWT is
  // renewed every 30s. Hosted Realtime CLOSES a private channel when its JWT expires
  // (observed at ~59.7s), so a non-renewing test client silently loses later hints.
  // TTL, subscription and wait deadlines are unchanged.
  let renewTimer = null;
  const pauseRenewal = () => { if (renewTimer) { clearInterval(renewTimer); renewTimer = null; } };
  const resumeRenewal = () => {
    pauseRenewal();
    renewTimer = setInterval(() => {
      if (client.getChannels().length === 0) return pauseRenewal();
      void refreshAuth().catch(() => {});
    }, 30000);
    renewTimer.unref();
  };
  resumeRenewal();
  return { client, channel, hints, waitForVersion, refreshAuth, pauseRenewal, resumeRenewal };
}

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function main() {
  const hosted = process.argv.includes("--hosted-staging") ? loadHostedStaging() : null;
  if (!hosted) { assertNoCloudTargetEnv(); assertLocalStack(); }
  const appCommit = getFlagValue(process.argv.slice(2), "--app-commit") || DEFAULT_APP_COMMIT;
  validateCommit(appCommit);
  execFileSync("git", ["-C", REPO_ROOT, "cat-file", "-e", `${appCommit}^{commit}`]);

  const stackEnv = hosted ? hosted.stackEnv : parseEnvFile(STACK_ENV_PATH);
  const databaseUrl = hosted ? "" : `postgresql://supabase_admin:${stackEnv.POSTGRES_PASSWORD}@127.0.0.1:55432/postgres`;
  const supabaseUrl = hosted ? hosted.url : "http://127.0.0.1:54321";
  const capabilitySecret = crypto.randomBytes(32).toString("hex");

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cinematch-gh52-2inst-"));
  const buildDir = path.join(tempRoot, "app");
  const inst1Dir = path.join(tempRoot, "inst1");
  const inst2Dir = path.join(tempRoot, "inst2");
  const preloadPath = path.join(tempRoot, "tmdb-offline-preload.cjs");
  const tarPath = path.join(tempRoot, "app.tar");

  let proc1 = null;
  let proc2 = null;
  let worker1 = null, worker2 = null, browser = null;
  let monitorDb = null;
  let monitorActive = false;
  let monitorLoop = null;
  const outboxMetrics = createOutboxMetricsCollector();
  const onChildLine = (line) => outboxMetrics.observeLogLine(line);
  const wsClients = [];
  const createdRoomIds = [];
  const db = new Client(hosted ? hosted.pgConfig : {
    host: "127.0.0.1",
    port: 55432,
    user: "supabase_admin",
    password: stackEnv.POSTGRES_PASSWORD,
    database: "postgres",
    connectionTimeoutMillis: 5000,
  });

  try {
    // 1. Extract exact PR #51 HEAD d82fa162 into isolated temp dir
    fs.mkdirSync(buildDir, { recursive: true });
    execFileSync("git", ["-C", REPO_ROOT, "archive", "--format=tar", "-o", tarPath, appCommit]);
    execFileSync("tar", ["-xf", tarPath, "-C", buildDir]);
    fs.unlinkSync(tarPath);

    if (process.platform === "win32") {
      execFileSync("cmd.exe", ["/d", "/s", "/c", "npm ci --prefer-offline --no-audit --no-fund"], {
        cwd: buildDir,
        stdio: "pipe",
      });
    } else {
      execFileSync("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], {
        cwd: buildDir,
        stdio: "pipe",
      });
    }

    // 2. Negative control: verify PR #51 supabasePublisher rejects http://127.0.0.1:54321 in NODE_ENV=production
    const negRes = execFileSync(
      process.execPath,
      [
        "--conditions=react-server",
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { createSupabasePublisher } from "./src/lib/server/realtime/supabasePublisher";
         let threw = false;
         try { createSupabasePublisher("http://127.0.0.1:54321", "secret"); } catch (e) { threw = /Invalid Supabase broadcast configuration/.test(e.message); }
         if (!threw) process.exit(2);
         console.log("NEG_PROD_LOOPBACK_REJECTED");`,
      ],
      {
        cwd: buildDir,
        env: { ...process.env, NODE_ENV: "production", CINEMATCH_ALLOW_LOCAL_REALTIME: "true" },
        encoding: "utf8",
      }
    ).trim();
    assert.equal(negRes, "NEG_PROD_LOOPBACK_REJECTED");

    // 3. Prepare two completely independent runtime directories (real src + real node_modules, zero junctions/env files)
    writeHermeticTmdbPreload(preloadPath, hosted ? new URL(hosted.url).hostname : "");
    fs.renameSync(buildDir, inst1Dir);
    fs.cpSync(inst1Dir, inst2Dir, { recursive: true });

    const baseAppEnv = {
      ...process.env,
      NODE_ENV: "development",
      CINEMATCH_ALLOW_LOCAL_REALTIME: "true",
      CINEMATCH_REALTIME_DIAGNOSTICS: "1",
      DATABASE_URL: databaseUrl,
      SUPABASE_URL: supabaseUrl,
      SUPABASE_SECRET_KEY: stackEnv.SERVICE_ROLE_KEY,
      SUPABASE_JWT_SECRET: stackEnv.JWT_SECRET,
      CINEMATCH_CAPABILITY_SECRET: capabilitySecret,
      TMDB_API_RAT: "synthetic-local-tmdb-rat",
      IPINFO_TOKEN: "synthetic-local-ipinfo",
      YOUTUBE_API_KEY: "synthetic-local-youtube",
      NEXT_PUBLIC_TMDB_POSTER_URL: "https://image.tmdb.org/t/p",
      NEXT_PUBLIC_IMAGE_BASE_URL: "https://image.tmdb.org/t/p",
      NODE_OPTIONS: `--require ${preloadPath}`,
      ALLOW_DESTRUCTIVE_PG_TESTS: "false",
      ...(hosted ? hosted.appEnv : {}),
    };

    const origin1 = `http://127.0.0.1:${PORT_1}`;
    const origin2 = `http://127.0.0.1:${PORT_2}`;
    proc1 = spawnNextInstance({ cwd: inst1Dir, port: PORT_1, env: { ...baseAppEnv, PORT: String(PORT_1) }, onLine: onChildLine });
    proc2 = spawnNextInstance({ cwd: inst2Dir, port: PORT_2, env: { ...baseAppEnv, PORT: String(PORT_2) }, onLine: onChildLine });
    await Promise.all([waitForServer(origin1, 90000), waitForServer(origin2, 90000)]);

    await db.connect();
    // On local Docker runs, attach a passive read-only sampler to separate oldest_pending_ms
    // from continuous_pending_ms and track retry/poison counts without adding sessions on hosted staging.
    async function sampleOutboxState(client) {
      if (!createdRoomIds.length) return;
      const res = await client.query(
        `SELECT
           count(*) FILTER (WHERE NOT dispatched AND NOT poison)::int AS pending,
           count(*) FILTER (WHERE poison)::int AS poison_count,
           COALESCE(sum(retry_count), 0)::int AS retry_count,
           COALESCE(EXTRACT(EPOCH FROM clock_timestamp() - min(created_at) FILTER (WHERE NOT dispatched AND NOT poison)) * 1000, 0)::float8 AS oldest_pending_ms
         FROM public.room_events
         WHERE room_id = ANY($1::uuid[])`,
        [createdRoomIds],
      );
      const row = res.rows[0];
      if (row) {
        outboxMetrics.observeDbSample({
          pending: row.pending,
          oldestPendingMs: row.oldest_pending_ms,
          retryCount: row.retry_count,
          poisonCount: row.poison_count,
        });
      }
    }
    if (!hosted) {
      monitorDb = new Client({
        host: "127.0.0.1",
        port: 55432,
        user: "supabase_admin",
        password: stackEnv.POSTGRES_PASSWORD,
        database: "postgres",
        connectionTimeoutMillis: 5000,
      });
      await monitorDb.connect();
      monitorActive = true;
      monitorLoop = (async () => {
        while (monitorActive) {
          try { await sampleOutboxState(monitorDb); } catch { /* passive local sampler */ }
          await new Promise((r) => setTimeout(r, 250));
        }
      })();
    }
    // New autonomous workers scan all public pending rows; refuse a developer
    // database containing rooms beyond the two explicit GH-52 synthetic seeds.
    if (hosted) await assertEmptyHostedApplication(db);
    const unknownRooms = await db.query("SELECT count(*)::int AS n FROM public.rooms WHERE id NOT IN ($1,$2)",
      ["00000000-0000-4000-8000-000000005201", "00000000-0000-4000-8000-000000005202"]);
    assert.equal(unknownRooms.rows[0].n, 0, "Synthetic-only qualification refused: unknown existing rooms");
    // The deployment contract requires autonomous workers during normal traffic,
    // too: a transient HTTP fast-path publish failure must be retried without GET.
    worker1 = spawnWorker({ cwd: inst1Dir, env: baseAppEnv, onLine: onChildLine });
    worker2 = spawnWorker({ cwd: inst2Dir, env: baseAppEnv, onLine: onChildLine });
    await Promise.all([waitForWorker(worker1), waitForWorker(worker2)]);

    // 4. Test A: Host creates room on Instance 1, Guest joins on Instance 2
    const createRes = await fetch(`${origin1}/api/rooms`, {
      method: "POST",
      headers: { origin: origin1, "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Host Inst1" }),
    });
    assert.equal(createRes.status, 201, `Create room expected 201, got ${createRes.status}`);
    const hostCookie = extractCookieHeader(createRes);
    const createdBody = await createRes.json();
    const roomId = createdBody.room.roomId;
    const roomCode = createdBody.room.code;
    createdRoomIds.push(roomId);

    const joinRes = await fetch(`${origin2}/api/rooms/join`, {
      method: "POST",
      headers: { origin: origin2, "content-type": "application/json" },
      body: JSON.stringify({ code: roomCode, displayName: "Guest Inst2" }),
    });
    let joinDiagnostic = "";
    if (joinRes.status !== 200) {
      joinDiagnostic = (await joinRes.clone().text()).slice(0, 3000);
      for (const value of [stackEnv.SERVICE_ROLE_KEY, stackEnv.JWT_SECRET, hosted?.pgConfig.password].filter(Boolean)) {
        joinDiagnostic = joinDiagnostic.split(value).join("[server credential redacted]");
      }
      joinDiagnostic = joinDiagnostic.replace(/eyJ[A-Za-z0-9_.-]+/g, "[JWT redacted]");
    }
    assert.equal(joinRes.status, 200, `Join room expected 200, got ${joinRes.status}; ${joinDiagnostic}`);
    const guestCookie = extractCookieHeader(joinRes);

    const hostWs = await connectRoomWs({ supabaseUrl, anonKey: stackEnv.ANON_KEY, origin: origin1, roomId, cookie: hostCookie });
    wsClients.push(hostWs.client);
    const guestWs = await connectRoomWs({ supabaseUrl, anonKey: stackEnv.ANON_KEY, origin: origin2, roomId, cookie: guestCookie });
    wsClients.push(guestWs.client);

    // Two real browser contexts run the actual client subscribe/reconcile module.
    const bundlePath = path.join(tempRoot, "browser-realtime.js");
    require(path.join(REPO_ROOT, "node_modules/esbuild")).buildSync({
      entryPoints: [path.join(inst1Dir, "src/lib/realtime/roomRealtime.ts")], bundle: true,
      format: "iife", globalName: "CineRealtime", platform: "browser", outfile: bundlePath,
    });
    browser = await require(path.join(REPO_ROOT, "node_modules/@playwright/test")).chromium.launch({ headless: true });
    const browserHost = await attachBrowserProbe(browser, { origin: origin1, cookie: hostCookie, roomId, supabaseUrl, anonKey: stackEnv.ANON_KEY, bundlePath });
    const browserGuest = await attachBrowserProbe(browser, { origin: origin2, cookie: guestCookie, roomId, supabaseUrl, anonKey: stackEnv.ANON_KEY, bundlePath });

    // 5. Test B: Cross-instance filter -> start -> confidential LIKE vote -> unanimous MATCHED
    const filterRes = await fetch(`${origin1}/api/rooms/${roomId}/filters`, {
      method: "PATCH",
      headers: { origin: origin1, cookie: hostCookie, "content-type": "application/json" },
      body: JSON.stringify({ sort_by: "vote_average.desc" }),
    });
    assert.equal(filterRes.status, 200);
    const filterBody = await filterRes.json();
    await guestWs.waitForVersion(filterBody.room.stateVersion);

    const startRes = await fetch(`${origin1}/api/rooms/${roomId}/start`, {
      method: "POST",
      headers: { origin: origin1, cookie: hostCookie, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(startRes.status, 200, `Start round expected 200, got ${startRes.status}`);
    const startBody = await startRes.json();
    await guestWs.waitForVersion(startBody.room.stateVersion);

    const snapGuestAfterStart = await fetch(`${origin2}/api/rooms/${roomId}`, { headers: { cookie: guestCookie } });
    assert.equal(snapGuestAfterStart.status, 200);
    const guestSnap1 = await snapGuestAfterStart.json();
    assert.equal(guestSnap1.room.status, "ACTIVE");
    assert.equal(guestSnap1.room.deck.length, 20);

    const cand0 = guestSnap1.room.deck[0];
    const hostVoteRes = await fetch(`${origin1}/api/rooms/${roomId}/votes`, {
      method: "POST",
      headers: { origin: origin1, cookie: hostCookie, "content-type": "application/json" },
      body: JSON.stringify({
        roundId: guestSnap1.room.currentRoundId,
        candidateId: cand0.candidateId,
        movieId: cand0.movieId,
        vote: "LIKE",
        operationId: crypto.randomUUID(),
      }),
    });
    assert.equal(hostVoteRes.status, 200);
    const hostVoteBody = await hostVoteRes.json();
    await guestWs.waitForVersion(hostVoteBody.room.stateVersion);

    // Verify zero vote leak in WS hints and Guest snapshot
    for (const hint of guestWs.hints) {
      assert.deepEqual(Object.keys(hint.payload).sort(), ["roomId", "version"], "WS hint must contain only roomId and version");
    }
    const snapGuestMid = await (await fetch(`${origin2}/api/rooms/${roomId}`, { headers: { cookie: guestCookie } })).json();
    assert.equal(snapGuestMid.room.status, "ACTIVE");
    assert.equal(Object.prototype.hasOwnProperty.call(snapGuestMid.viewer.userVotes ?? {}, cand0.candidateId), false);
    assert.equal(JSON.stringify(snapGuestMid).includes('"LIKE"'), false, "Host LIKE vote must not leak to Guest snapshot");

    // Guest votes LIKE on Instance 2 -> Host WS on Instance 1 converges to MATCHED
    const guestVoteRes = await fetch(`${origin2}/api/rooms/${roomId}/votes`, {
      method: "POST",
      headers: { origin: origin2, cookie: guestCookie, "content-type": "application/json" },
      body: JSON.stringify({
        roundId: guestSnap1.room.currentRoundId,
        candidateId: cand0.candidateId,
        movieId: cand0.movieId,
        vote: "LIKE",
        operationId: crypto.randomUUID(),
      }),
    });
    assert.equal(guestVoteRes.status, 200);
    const guestVoteBody = await guestVoteRes.json();
    await hostWs.waitForVersion(guestVoteBody.room.stateVersion);

    const hostFinalSnap = await (await fetch(`${origin1}/api/rooms/${roomId}`, { headers: { cookie: hostCookie } })).json();
    assert.equal(hostFinalSnap.room.status, "MATCHED");
    assert.equal(hostFinalSnap.room.matchedMovieId, cand0.movieId);
    // Deliver real duplicate, stale and future invalidation hints over Supabase.
    // Unchanged DB snapshots must not emit a second MATCHED callback/animation.
    const probeLoads = await Promise.all([browserHost, browserGuest].map(p => p.page.evaluate(() => globalThis.cineSnapshotLoads)));
    for (const version of [hostFinalSnap.room.stateVersion, hostFinalSnap.room.stateVersion - 1, hostFinalSnap.room.stateVersion + 2]) {
      const sent = await fetch(`${supabaseUrl}/realtime/v1/api/broadcast/${encodeURIComponent(`room:${roomId}`)}/events/room_changed?private=true`, {
        method: "POST", headers: { apikey: stackEnv.SERVICE_ROLE_KEY, "content-type": "application/json" },
        body: JSON.stringify({ roomId, version }),
      });
      assert.equal(sent.ok, true);
    }
    await guestWs.waitForVersion(hostFinalSnap.room.stateVersion + 2);
    await Promise.all([browserHost, browserGuest].map((probe, i) => probe.page.waitForFunction(
      previous => globalThis.cineSnapshotLoads > previous, probeLoads[i])));
    await Promise.all([browserHost, browserGuest].map(async probe => {
      await probe.page.waitForFunction(() => document.body.textContent === "MATCHED");
      const latest = await probe.page.evaluate(() => globalThis.cineSnapshots.at(-1));
      assert.equal(latest.room.matchedMovieId, cand0.movieId);
      assert.equal(await probe.page.evaluate(() => globalThis.cineSnapshots.filter(s => s.room.status === "MATCHED").length), 1);
      await probe.stop();
    }));
    // Browser polling is stopped BEFORE the no-request crash recovery window.
    await browser.close(); browser = null;
    for (const size of [3, 4, 5]) await qualifyGroup(size, { origin1, origin2, supabaseUrl,
      anonKey: stackEnv.ANON_KEY, createdRoomIds, wsClients });

    // 6. Test C: Reconnect + gap replay + out-of-order / duplicate reconciler resilience
    const create2 = await fetch(`${origin1}/api/rooms`, {
      method: "POST",
      headers: { origin: origin1, "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Reconnect Host" }),
    });
    assert.equal(create2.status, 201);
    const host2Cookie = extractCookieHeader(create2);
    const room2 = (await create2.json()).room;
    createdRoomIds.push(room2.roomId);

    const join2 = await fetch(`${origin2}/api/rooms/join`, {
      method: "POST",
      headers: { origin: origin2, "content-type": "application/json" },
      body: JSON.stringify({ code: room2.code, displayName: "Reconnect Guest" }),
    });
    assert.equal(join2.status, 200);
    const guest2Cookie = extractCookieHeader(join2);

    const guest2WsA = await connectRoomWs({ supabaseUrl, anonKey: stackEnv.ANON_KEY, origin: origin2, roomId: room2.roomId, cookie: guest2Cookie });
    wsClients.push(guest2WsA.client);
    // Disconnect Guest WS before offline mutations
    await guest2WsA.client.removeAllChannels();
    await guest2WsA.client.realtime.disconnect();

    for (const sort_by of ["vote_average.desc", "primary_release_date.desc", "popularity.desc"]) {
      const res = await fetch(`${origin1}/api/rooms/${room2.roomId}/filters`, {
        method: "PATCH",
        headers: { origin: origin1, cookie: host2Cookie, "content-type": "application/json" },
        body: JSON.stringify({ sort_by }),
      });
      assert.equal(res.status, 200);
    }

    const guest2WsB = await connectRoomWs({ supabaseUrl, anonKey: stackEnv.ANON_KEY, origin: origin2, roomId: room2.roomId, cookie: guest2Cookie });
    wsClients.push(guest2WsB.client);
    const replayRes = await fetch(`${origin2}/api/rooms/${room2.roomId}/events?since=2`, { headers: { cookie: guest2Cookie } });
    assert.equal(replayRes.status, 200);
    const replayBody = await replayRes.json();
    assert.deepEqual(replayBody.events.map((e) => e.version), [3, 4, 5]);

    const reconTsxBin = path.join(inst1Dir, "node_modules", "tsx", "dist", "cli.mjs");
    const reconOut = execFileSync(
      process.execPath,
      [
        reconTsxBin,
        "-e",
        `import assert from "node:assert/strict";
         import { createRoomReconciler } from "./src/lib/realtime/roomReconciler";
         (async () => {
           let v = 4; const seen = [];
           const r = createRoomReconciler({
             loadSnapshot: async () => ({ stateVersion: v, snapshot: { v } }),
             onSnapshot: ({ stateVersion }) => seen.push(stateVersion),
           });
           await r.connected();
           await r.notify(2);
           await r.notify(4);
           v = 7; await r.notify(7);
           await r.notify(6);
           await r.notify(7);
           assert.deepEqual(seen, [4, 7]);
           console.log("RECONCILER_OK");
         })().catch((e) => { console.error(e); process.exit(1); });`,
      ],
      { cwd: inst1Dir, encoding: "utf8" }
    ).trim();
    assert.equal(reconOut, "RECONCILER_OK");

    // 7. Actual authority COMMIT -> committer SIGKILL -> independent worker recovery.
    // No app HTTP requests, browser polling, or request-assisted trigger in this window.
    // Renew the WS capability immediately BEFORE the window (full 60s TTL), then pause
    // renewal so no app HTTP request occurs inside it. Resumed after WS recovery below.
    await guest2WsB.refreshAuth();
    guest2WsB.pauseRenewal();
    // Earlier room-1 clients stay subscribed but must issue no app HTTP in the window.
    hostWs.pauseRenewal(); guestWs.pauseRenewal();
    await Promise.all([stopChild(worker1), stopChild(worker2)]);
    worker1 = null; worker2 = null;
    assert.equal(await stopChild(proc1), true, "Instance 1 must stop and close both output streams");
    const inst2Health = await fetch(`${origin2}/api/rooms/${room2.roomId}`, { headers: { cookie: guest2Cookie } });
    assert.equal(inst2Health.status, 200, "Instance 2 must stay available while Instance 1 is down");

    const actor = (await db.query("SELECT host_participant_id FROM public.rooms WHERE id=$1", [room2.roomId])).rows[0].host_participant_id;
    assert.equal(await crashAfterAuthorityCommit({ cwd: inst1Dir, env: baseAppEnv, roomId: room2.roomId, actorParticipantId: actor, sortBy: "vote_average.desc" }), 6);
    const firstCommitReceiptAt = performance.now();
    assert.equal((await db.query("SELECT dispatched FROM public.room_events WHERE room_id=$1 AND version=6", [room2.roomId])).rows[0].dispatched, false);
    worker1 = spawnWorker({ cwd: inst1Dir, env: baseAppEnv, onLine: onChildLine });
    worker2 = spawnWorker({ cwd: inst2Dir, env: baseAppEnv, onLine: onChildLine });
    await Promise.all([waitForWorker(worker1), waitForWorker(worker2)]);
    const recoveredFirst = await guest2WsB.waitForVersion(6);
    await waitForAcknowledgement(db, room2.roomId, 6);
    const firstAckAt = performance.now();
    const outboxCheck = await db.query("SELECT dispatched FROM public.room_events WHERE room_id = $1 AND version = 6", [room2.roomId]);
    assert.equal(outboxCheck.rows[0].dispatched, true, "Recovered outbox row must be marked dispatched=true");
    assert.equal(guest2WsB.hints.filter(h => h.payload.version === 6).length, 1, "Concurrent workers must serialize the ordinary send/ack path");

    // Stop BOTH dispatchers, commit another real mutation, restart only worker2.
    await Promise.all([stopChild(worker1), stopChild(worker2)]);
    assert.equal(await crashAfterAuthorityCommit({ cwd: inst1Dir, env: baseAppEnv, roomId: room2.roomId, actorParticipantId: actor, sortBy: "popularity.desc" }), 7);
    const secondCommitReceiptAt = performance.now();
    assert.equal((await db.query("SELECT dispatched FROM public.room_events WHERE room_id=$1 AND version=7", [room2.roomId])).rows[0].dispatched, false);
    worker2 = spawnWorker({ cwd: inst2Dir, env: baseAppEnv, onLine: onChildLine });
    await waitForWorker(worker2);
    const recoveredSecond = await guest2WsB.waitForVersion(7);
    await waitForAcknowledgement(db, room2.roomId, 7);
    const secondAckAt = performance.now();
    assert.deepEqual([...new Set(guest2WsB.hints.map(hint => hint.payload.version).filter(version => version === 6 || version === 7))], [6, 7]);
    console.log("CINE026_WORKER_RECOVERY " + JSON.stringify({
      appCommit,
      versions: [6, 7],
      receiptToPrivateHintMs: [
        Math.round(recoveredFirst.receivedAtMs - firstCommitReceiptAt),
        Math.round(recoveredSecond.receivedAtMs - secondCommitReceiptAt),
      ],
      receiptToDurableReadbackMs: [
        Math.round(firstAckAt - firstCommitReceiptAt),
        Math.round(secondAckAt - secondCommitReceiptAt),
      ],
    }));
    // HTTP resumes only AFTER autonomous recovery has been observed over WS.
    guest2WsB.resumeRenewal();
    proc1 = spawnNextInstance({ cwd: inst1Dir, port: PORT_1, env: { ...baseAppEnv, PORT: String(PORT_1) }, onLine: onChildLine });
    await waitForServer(origin1, 90000);
    // The first measured request must not also pay the restarted dev server's compile and pool cold start.
    console.log("CINE026_STEP8_WARMUP " + JSON.stringify(await warmRestartedInstance({ origin: origin1, roomId: room2.roomId, cookie: host2Cookie })));

    // 8. Test E: Measured request-to-WebSocket latency over 30 real mutations (Instance 1 -> Postgres -> Realtime -> Guest WS)
    // Refresh outside the no-HTTP recovery window; hosted runs can exceed the
    // original signed token's 60-second lifetime before the latency section.
    const latencyGuest = await connectRoomWs({ supabaseUrl, anonKey: stackEnv.ANON_KEY, origin: origin2, roomId: room2.roomId, cookie: guest2Cookie });
    wsClients.push(latencyGuest.client);
    latencyGuest.pauseRenewal(); // this section renews manually, outside measured operations
    const latenciesMs = [];
    let latencyAuthRenewals = 0, lastRenewedAt = performance.now();
    let currentVersion = 7;
    for (let i = 0; i < 30; i++) {
      // Match the application's short-lived JWT renewal; never lengthen TTL or
      // start a refresh timer in the preceding autonomous/no-HTTP fault window.
      if (performance.now() - lastRenewedAt >= 25000) {
        await latencyGuest.refreshAuth();
        lastRenewedAt = performance.now();
        latencyAuthRenewals++;
      }
      currentVersion += 1;
      const sort_by = i % 2 === 0 ? "vote_average.desc" : "popularity.desc";
      const t0 = performance.now();
      const first = { status: null, ms: null };
      let res, wsEvent;
      try {
        [res, wsEvent] = await Promise.all([
          fetch(`${origin1}/api/rooms/${room2.roomId}/filters`, {
            method: "PATCH",
            headers: { origin: origin1, cookie: host2Cookie, "content-type": "application/json" },
            body: JSON.stringify({ sort_by }),
          }).then(response => { first.status = response.status; first.ms = Math.round(performance.now() - t0); return response; }),
          latencyGuest.waitForVersion(currentVersion, 5000),
        ]);
      } catch (error) {
        // Without this a timeout cannot tell a slow or failed request from a request that committed but never produced a hint.
        if (i === 0) console.log("CINE026_STEP8_FIRST " + JSON.stringify({ ...first, hintReceived: false }));
        throw error;
      }
      assert.equal(res.status, 200);
      latenciesMs.push(wsEvent.receivedAtMs - t0);
    }
    const sorted = [...latenciesMs].sort((a, b) => a - b);
    await sampleOutboxState(db);
    outboxMetrics.recordPrivateWsLatency(latenciesMs, {
      uiPollFallbackUsed: false,
      appHttpReadsDuringWindow: 0,
    });
    const separatedOutboxMetrics = outboxMetrics.summary();
    console.log("CINE063_OUTBOX_METRICS " + JSON.stringify(separatedOutboxMetrics));

    console.log(
      JSON.stringify(
        {
          ok: true,
          appCommit,
          environment: hosted ? `hosted:${hosted.project}` : "local Docker",
          negativeProdControl: "PASS",
          twoInstances: { port1: PORT_1, port2: PORT_2 },
          unanimousMatchConverged: true,
          votePrivacyVerified: true,
          reconnectGapReplayVerified: true,
          outOfOrderDuplicateIgnored: true,
          realBrowserTabsConverged: true,
          realDuplicateStaleHintsDidNotRepeatMatch: true,
          multiClientGroupSizes: [2, 3, 4, 5],
          processCrashAfterAuthorityCommitRecovered: true,
          recoveryTrigger: "independent worker timer; no app HTTP after commit until WS receipt",
          autonomousNoTrafficRecovery: true,
          dispatcherRestartRecovered: true,
          concurrentDispatcherProcesses: 2,
          outboxMetrics: separatedOutboxMetrics,
          latencySamplesMs: latenciesMs.map(value => Number(value.toFixed(3))),
          latencyAuthRenewals,
          latencyMs: {
            samples: sorted.length,
            min: Number(sorted[0].toFixed(2)),
            p50: percentile(sorted, 50),
            p95: percentile(sorted, 95),
            p99: percentile(sorted, 99),
            max: Number(sorted[sorted.length - 1].toFixed(2)),
          },
        },
        null,
        2
      )
    );
  } catch (err) {
    console.error("--- INSTANCE 1 LOGS ---\n" + (proc1?.getLogs() || ""));
    console.error("--- INSTANCE 2 LOGS ---\n" + (proc2?.getLogs() || ""));
    // Read-only failure diagnostics: separate "never published" from "published but not
    // delivered" (outbox row state + worker logs). Adds output only; asserts nothing.
    console.error("--- WORKER 1 LOGS ---\n" + (worker1?.getLogs() || "") + "\n--- WORKER 2 LOGS ---\n" + (worker2?.getLogs() || ""));
    try {
      if (createdRoomIds.length) {
        const rows = (await db.query(
          "SELECT room_id, version, dispatched, retry_count, permanent_retry_count, poison, created_at, dispatched_at, " +
          "ROUND(EXTRACT(EPOCH FROM (dispatched_at - created_at))::numeric, 2) AS dispatch_lag_s " +
          "FROM public.room_events WHERE room_id = ANY($1::uuid[]) ORDER BY created_at DESC, version DESC LIMIT 12", [createdRoomIds])).rows;
        console.error("--- OUTBOX ROW STATE (newest 12, read-only) ---\n" + JSON.stringify(rows, null, 1) + "\nFAILURE_UTC " + new Date().toISOString());
      }
    } catch (diagError) { console.error("Outbox diagnostics unavailable:", diagError.message); }
    throw err;
  } finally {
    monitorActive = false;
    if (monitorLoop) await monitorLoop.catch(() => {});
    if (monitorDb) await monitorDb.end().catch(() => {});
    if (browser) await browser.close();
    await Promise.all([stopChild(worker1), stopChild(worker2)]);
    await Promise.allSettled(wsClients.map((c) => c.removeAllChannels()));
    await Promise.allSettled(
      wsClients.map((c) => Promise.race([c.realtime.disconnect(), new Promise((r) => setTimeout(r, 250))]))
    );
    await stopChild(proc1);
    await stopChild(proc2);
    try {
      if (createdRoomIds.length > 0) {
        await db.query("UPDATE public.rooms SET status = 'EXPIRED', expires_at = NOW() - INTERVAL '1 second' WHERE id = ANY($1::uuid[])", [createdRoomIds]);
        await db.query("DELETE FROM public.rooms WHERE id = ANY($1::uuid[])", [createdRoomIds]);
        const leftover = await db.query("SELECT count(*)::int AS cnt FROM public.rooms WHERE id = ANY($1::uuid[])", [createdRoomIds]);
        assert.equal(leftover.rows[0].cnt, 0, "Teardown must remove temporary qualification rooms");
        console.log(JSON.stringify({ fixtureCleanup: "PASS", remainingOwnedRooms: leftover.rows[0].cnt }));
      }
    } finally {
      await db.end().catch(() => {});
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

// CINE-019 reuses these process helpers; requiring this file must not run the qualification.
module.exports = { writeHermeticTmdbPreload, waitForServer, spawnNextInstance, stopChild, spawnWorker, waitForWorker, extractCookieHeader };

if (require.main === module) {
  main()
    .catch((error) => {
      console.error("Two-instance qualification failed:", error);
      process.exitCode = 1;
    })
    .finally(() => {
      process.exit(process.exitCode ?? 0);
    });
}
