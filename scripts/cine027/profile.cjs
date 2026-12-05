"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

/**
 * Reproducible CINE-027 production performance profiler.
 *
 * Runs against a production Next.js build (`next build` + `next start`) with deterministic
 * offline TMDB mocks (`tests/fixtures/mock-tmdb.cjs`) and local SQLite authority store.
 * Captures:
 *  1. Client JS & CSS bundle inventory (.next/static/chunks raw + gzip bytes)
 *  2. Chromium mobile Web Vitals & network transfer (3 cold + 3 warm runs per route)
 *  3. Lighthouse mobile Performance, LCP, CLS, TBT, FCP, TTFB (3 cold + 3 warm runs)
 *  4. 100 rooms x 5 guests synthetic load test with state-event timestamps & p50/p95/p99
 *  5. Sample non-PII `[CINEMATCH_ROOM_OBS]` observability log lines
 *
 * Usage:
 *   node scripts/cine027/profile.cjs --label after --out docs/artifacts/cine-027/after-profile.json
 */

const { spawn, spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { scanNextBundle } = require("./bundle-report.cjs");

function parseArgs(argv) {
  const opts = {
    worktree: process.cwd(),
    label: "profile",
    out: null,
    port: 3077,
    skipLighthouse: process.env.CINE027_SKIP_LIGHTHOUSE === "1",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--worktree" && argv[i + 1]) opts.worktree = path.resolve(argv[++i]);
    else if (arg === "--label" && argv[i + 1]) opts.label = argv[++i];
    else if (arg === "--out" && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (arg === "--port" && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === "--skip-lighthouse") opts.skipLighthouse = true;
  }
  if (!opts.out) {
    opts.out = path.join(os.tmpdir(), `cine027-${opts.label}.json`);
  }
  return opts;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarizeMs(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    min: sorted.length ? Number(sorted[0].toFixed(2)) : 0,
    avg: sorted.length ? Number((sum / sorted.length).toFixed(2)) : 0,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length ? Number(sorted[sorted.length - 1].toFixed(2)) : 0,
  };
}

async function waitForServer(origin, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/cinematch/room`, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server at ${origin} did not become ready within ${timeoutMs}ms`);
}

function extractSetCookie(res) {
  const raw =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie")].filter(Boolean);
  return raw
    .map((c) => c.split(";")[0])
    .filter(Boolean)
    .join("; ");
}

function findLcpNodeSnippet(node) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "node" && typeof node.snippet === "string" && node.snippet.length > 0) {
    return node.snippet;
  }
  if (node.node && typeof node.node.snippet === "string" && node.node.snippet.length > 0) {
    return node.node.snippet;
  }
  if (Array.isArray(node.items)) {
    for (const child of node.items) {
      const found = findLcpNodeSnippet(child);
      if (found) return found;
    }
  }
  return null;
}

function extractLcpElement(audits) {
  for (const key of ["lcp-breakdown-insight", "largest-contentful-paint-element", "lcp-discovery-insight"]) {
    const found = findLcpNodeSnippet(audits?.[key]?.details);
    if (found) return found;
  }
  return null;
}

async function runLighthouse(url, chromePath, mode) {
  const tmpOut = path.join(os.tmpdir(), `lh-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  const lhArgs = [
    "--yes",
    "lighthouse",
    url,
    "--output=json",
    `--output-path=${tmpOut}`,
    "--only-categories=performance",
    "--form-factor=mobile",
    "--screenEmulation.mobile=true",
    "--screenEmulation.width=390",
    "--screenEmulation.height=844",
    "--screenEmulation.deviceScaleFactor=3",
    "--throttling-method=simulate",
    "--chrome-flags=--headless=new --no-sandbox --disable-gpu",
    "--quiet",
  ];
  if (mode === "warm") {
    lhArgs.push("--disable-storage-reset");
  }
  const env = { ...process.env, CHROME_PATH: chromePath };
  const res =
    process.platform === "win32"
      ? spawnSync("cmd.exe", ["/d", "/s", "/c", "npx.cmd", ...lhArgs], {
          env,
          encoding: "utf8",
          timeout: 120000,
          windowsHide: true,
        })
      : spawnSync("npx", lhArgs, { env, encoding: "utf8", timeout: 120000 });

  if (res.status !== 0 || !fs.existsSync(tmpOut)) {
    return { ok: false, status: res.status, stderr: (res.stderr || "").slice(-500) };
  }
  const report = JSON.parse(fs.readFileSync(tmpOut, "utf8"));
  try {
    fs.unlinkSync(tmpOut);
  } catch {}
  const audits = report.audits || {};
  return {
    ok: true,
    lighthouseVersion: report.lighthouseVersion,
    performanceScore: Math.round((report.categories?.performance?.score ?? 0) * 100),
    lcpMs: Math.round(audits["largest-contentful-paint"]?.numericValue ?? -1),
    cls: Number((audits["cumulative-layout-shift"]?.numericValue ?? -1).toFixed(4)),
    tbtMs: Math.round(audits["total-blocking-time"]?.numericValue ?? -1),
    fcpMs: Math.round(audits["first-contentful-paint"]?.numericValue ?? -1),
    ttfbMs: Math.round(audits["server-response-time"]?.numericValue ?? -1),
    siMs: Math.round(audits["speed-index"]?.numericValue ?? -1),
    totalByteWeight: Math.round(audits["total-byte-weight"]?.numericValue ?? -1),
    bootupTimeMs: Math.round(audits["bootup-time"]?.numericValue ?? -1),
    unusedJsBytes: Math.round(audits["unused-javascript"]?.details?.overallSavingsBytes ?? 0),
    lcpElement: extractLcpElement(audits),
  };
}

async function measureWebVitalsAndTransfer(browser, origin, url, options = {}) {
  const { cookieHeader = null, clickSelector = null, waitSelector = null, warmRuns = 3, coldRuns = 3 } = options;
  const results = { cold: [], warm: [] };

  const measureOnce = async (page, label) => {
    const jsBytes = { raw: 0, count: 0 };
    const imgBytes = { raw: 0, count: 0 };
    const apiRequests = [];
    const onResponse = async (res) => {
      try {
        const req = res.request();
        const type = req.resourceType();
        const u = res.url();
        if (u.includes("/api/")) apiRequests.push({ path: new URL(u).pathname, status: res.status() });
        if (type === "script") {
          const body = await res.body().catch(() => null);
          jsBytes.count++;
          if (body) jsBytes.raw += body.length;
        } else if (type === "image") {
          const body = await res.body().catch(() => null);
          imgBytes.count++;
          if (body) imgBytes.raw += body.length;
        }
      } catch {}
    };
    page.on("response", onResponse);

    await page.addInitScript(() => {
      window.__cineVitals = { lcp: null, cls: 0, inp: 0, fcp: null };
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) window.__cineVitals.lcp = e.startTime;
        }).observe({ type: "largest-contentful-paint", buffered: true });
      } catch {}
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (!e.hadRecentInput) window.__cineVitals.cls += e.value;
          }
        }).observe({ type: "layout-shift", buffered: true });
      } catch {}
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (e.duration > window.__cineVitals.inp) window.__cineVitals.inp = e.duration;
          }
        }).observe({ type: "event", buffered: true, durationThreshold: 0 });
      } catch {}
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (e.name === "first-contentful-paint") window.__cineVitals.fcp = e.startTime;
          }
        }).observe({ type: "paint", buffered: true });
      } catch {}
    });

    const t0 = performance.now();
    await page.goto(url, { waitUntil: "networkidle", timeout: 30000 });
    if (waitSelector) {
      await page.waitForSelector(waitSelector, { timeout: 15000 }).catch(() => {});
    }
    await page.waitForTimeout(300);
    if (clickSelector) {
      const el = page.locator(clickSelector).first();
      if (await el.isVisible().catch(() => false)) {
        await el.click({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(150);
      }
    }
    const wallMs = Math.round(performance.now() - t0);
    const vitals = await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      return {
        ttfbMs: nav ? Math.round(nav.responseStart - nav.requestStart) : null,
        domInteractiveMs: nav ? Math.round(nav.domInteractive) : null,
        loadEventMs: nav ? Math.round(nav.loadEventEnd) : null,
        fcpMs: window.__cineVitals?.fcp !== null ? Math.round(window.__cineVitals.fcp) : null,
        lcpMs: window.__cineVitals?.lcp !== null ? Math.round(window.__cineVitals.lcp) : null,
        cls: Number((window.__cineVitals?.cls ?? 0).toFixed(4)),
        inpMs: Math.round(window.__cineVitals?.inp ?? 0),
      };
    });
    page.off("response", onResponse);
    return {
      label,
      wallMs,
      ...vitals,
      jsCount: jsBytes.count,
      jsRawBytes: jsBytes.raw,
      imgCount: imgBytes.count,
      apiCount: apiRequests.length,
    };
  };

  for (let i = 0; i < coldRuns; i++) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    if (cookieHeader) {
      const [name, ...rest] = cookieHeader.split("=");
      await ctx.addCookies([{ name, value: rest.join("="), url: origin }]);
    }
    const page = await ctx.newPage();
    results.cold.push(await measureOnce(page, `cold-${i + 1}`));
    await ctx.close();
  }

  const warmCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  if (cookieHeader) {
    const [name, ...rest] = cookieHeader.split("=");
    await warmCtx.addCookies([{ name, value: rest.join("="), url: origin }]);
  }
  const warmPage = await warmCtx.newPage();
  await warmPage.goto(url, { waitUntil: "networkidle", timeout: 30000 });
  for (let i = 0; i < warmRuns; i++) {
    results.warm.push(await measureOnce(warmPage, `warm-${i + 1}`));
  }
  await warmCtx.close();
  return results;
}

async function run100x5Load(origin) {
  const ROOMS = 100;
  const GUESTS = 5;
  const CONCURRENCY = 20;
  const startedAt = new Date().toISOString();
  const wallStart = performance.now();

  const latencies = { create: [], join: [], start: [], vote: [], allEvents: [] };
  let totalRequests = 0;
  let errorRequests = 0;
  let matchedRooms = 0;
  let inFlight = 0;
  let peakConcurrency = 0;
  const eventSamplesByOp = { create: [], join: [], start: [], vote: [] };

  async function timedFetch(url, init, bucket, roomIdx) {
    totalRequests++;
    inFlight++;
    if (inFlight > peakConcurrency) peakConcurrency = inFlight;
    const t0 = performance.now();
    const ts = new Date().toISOString();
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
      const body = await res.json().catch(() => null);
      const ms = performance.now() - t0;
      if (!res.ok) {
        errorRequests++;
        return { ok: false, status: res.status, ms, body, res };
      }
      latencies[bucket].push(ms);
      latencies.allEvents.push(ms);
      if (eventSamplesByOp[bucket] && eventSamplesByOp[bucket].length < 10) {
        eventSamplesByOp[bucket].push({
          roomIdx,
          op: bucket,
          at: ts,
          ms: Number(ms.toFixed(2)),
          version: body?.room?.stateVersion ?? null,
        });
      }
      return { ok: true, status: res.status, ms, body, res };
    } catch (err) {
      errorRequests++;
      return { ok: false, status: 0, ms: performance.now() - t0, error: String(err) };
    } finally {
      inFlight--;
    }
  }

  async function runRoom(roomIdx) {
    const ip = `198.51.100.${(roomIdx % 250) + 1}`;
    const baseHeaders = {
      origin,
      "content-type": "application/json",
      "x-vercel-forwarded-for": ip,
    };
    const createRes = await timedFetch(
      `${origin}/api/rooms`,
      { method: "POST", headers: baseHeaders, body: JSON.stringify({ displayName: `Host${roomIdx}` }) },
      "create",
      roomIdx
    );
    if (!createRes.ok) return;
    const roomId = createRes.body.room.roomId;
    const code = createRes.body.room.code;
    const hostCookie = extractSetCookie(createRes.res);

    const joinResults = await Promise.all(
      Array.from({ length: GUESTS - 1 }, (_, g) =>
        timedFetch(
          `${origin}/api/rooms/join`,
          {
            method: "POST",
            headers: {
              ...baseHeaders,
              "x-vercel-forwarded-for": `203.0.113.${((roomIdx * 4 + g) % 250) + 1}`,
            },
            body: JSON.stringify({ code, displayName: `Guest${g + 1}` }),
          },
          "join",
          roomIdx
        )
      )
    );
    if (joinResults.some((r) => !r.ok)) return;
    const cookies = [hostCookie, ...joinResults.map((r) => extractSetCookie(r.res))];

    const startRes = await timedFetch(
      `${origin}/api/rooms/${roomId}/start`,
      { method: "POST", headers: { ...baseHeaders, cookie: hostCookie }, body: "{}" },
      "start",
      roomIdx
    );
    if (!startRes.ok) return;
    const roundId = startRes.body.room.currentRoundId;
    const cand0 = startRes.body.room.deck[0];

    const voteResults = await Promise.all(
      cookies.map((cookie, idx) =>
        timedFetch(
          `${origin}/api/rooms/${roomId}/votes`,
          {
            method: "POST",
            headers: { ...baseHeaders, cookie },
            body: JSON.stringify({
              roundId,
              candidateId: cand0.candidateId,
              movieId: cand0.movieId,
              vote: "LIKE",
              operationId: `cine027-${roomIdx}-${idx}-${cand0.movieId}`,
            }),
          },
          "vote",
          roomIdx
        )
      )
    );
    if (voteResults.some((r) => r.ok && r.body?.room?.status === "MATCHED")) {
      matchedRooms++;
    }
  }

  let nextIdx = 0;
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (nextIdx < ROOMS) {
      const idx = nextIdx++;
      await runRoom(idx);
    }
  });
  await Promise.all(workers);

  const wallMs = Math.round(performance.now() - wallStart);
  const errorRatePct = totalRequests ? Number(((errorRequests / totalRequests) * 100).toFixed(3)) : 0;

  return {
    rooms: ROOMS,
    guestsPerRoom: GUESTS,
    totalGuests: ROOMS * GUESTS,
    roomConcurrency: CONCURRENCY,
    startedAt,
    completedAt: new Date().toISOString(),
    wallMs,
    totalRequests,
    errorRequests,
    errorRatePct,
    matchedRooms,
    peakInFlightRequests: peakConcurrency,
    latencyMs: {
      create: summarizeMs(latencies.create),
      join: summarizeMs(latencies.join),
      start: summarizeMs(latencies.start),
      vote: summarizeMs(latencies.vote),
      allStateEvents: summarizeMs(latencies.allEvents),
    },
    sampleEventTimestamps: [
      ...eventSamplesByOp.create,
      ...eventSamplesByOp.join,
      ...eventSamplesByOp.start,
      ...eventSamplesByOp.vote,
    ],
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const origin = `http://127.0.0.1:${opts.port}`;
  const { chromium } = require(require.resolve("@playwright/test", { paths: [opts.worktree] }));

  const bundle = scanNextBundle(opts.worktree);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cine027-prof-"));
  const dbPath = path.join(tmpDir, "cine027.sqlite");
  const mockLogPath = path.join(tmpDir, "mock-req.json");

  const env = {
    ...process.env,
    NODE_ENV: "production",
    VERCEL: "1",
    CINEMATCH_APP_ORIGIN: origin,
    CINEMATCH_ALLOW_LOCAL_SQLITE_IN_PROD: "true",
    CINEMATCH_SQLITE_PATH: dbPath,
    CINEMATCH_CAPABILITY_SECRET: randomBytes(32).toString("hex"),
    TMDB_API_RAT: "cine027-offline-mock-token",
    NEXT_PUBLIC_TMDB_POSTER_URL: "https://image.tmdb.org/t/p",
    NEXT_PUBLIC_IMAGE_BASE_URL: "https://image.tmdb.org/t/p",
    NEXT_TELEMETRY_DISABLED: "1",
    CINE026_MOCK_REQUEST_LOG: mockLogPath,
    NODE_OPTIONS: `--require ${path.join(opts.worktree, "tests", "fixtures", "mock-tmdb.cjs")}`,
  };
  delete env.DATABASE_URL;
  delete env.SUPABASE_DB_URL;

  const nextBin = require.resolve("next/dist/bin/next", { paths: [opts.worktree] });
  const server = spawn(process.execPath, [nextBin, "start", "-H", "127.0.0.1", "-p", String(opts.port)], {
    cwd: opts.worktree,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const obsLines = [];
  for (const s of ["stdout", "stderr"]) {
    server[s].on("data", (chunk) => {
      const text = chunk.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        if (line.includes("[CINEMATCH_ROOM_OBS]")) {
          if (obsLines.length < 30) obsLines.push(line.trim());
        }
      }
    });
  }

  try {
    await waitForServer(origin);

    const createRes = await fetch(`${origin}/api/rooms`, {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        "x-vercel-forwarded-for": "198.51.100.254",
      },
      body: JSON.stringify({ displayName: "ProfileHost" }),
    });
    const roomData = await createRes.json().catch(() => null);
    if (!createRes.ok || !roomData?.room?.roomId) {
      throw new Error(`Setup room create failed: status=${createRes.status}`);
    }
    const hostCookie = extractSetCookie(createRes);
    const roomUrl = `${origin}/cinematch/room/${roomData.room.roomId}`;

    const chromePath = chromium.executablePath();
    const browser = await chromium.launch({ headless: true });
    const webVitals = {};
    try {
      webVitals.discovery = await measureWebVitalsAndTransfer(browser, origin, `${origin}/`, {
        waitSelector: "main img, h1, h2",
        clickSelector: "button[role='tab']",
      });
      webVitals.roomEntry = await measureWebVitalsAndTransfer(browser, origin, `${origin}/cinematch/room`, {
        waitSelector: "[data-testid='cm-room-form'][data-hydrated='true']",
        clickSelector: "button:has-text('Join')",
      });
      webVitals.roomLobby = await measureWebVitalsAndTransfer(browser, origin, roomUrl, {
        cookieHeader: hostCookie,
        waitSelector: "[data-testid='cm-lobby']",
        clickSelector: "[data-testid='cm-connection-banner'] button",
      });
    } finally {
      await browser.close();
    }

    const lighthouse = {};
    if (!opts.skipLighthouse) {
      for (const [name, targetUrl] of [
        ["discovery", `${origin}/`],
        ["roomEntry", `${origin}/cinematch/room`],
      ]) {
        const cold = [];
        const warm = [];
        for (let i = 0; i < 3; i++) cold.push(await runLighthouse(targetUrl, chromePath, "cold"));
        for (let i = 0; i < 3; i++) warm.push(await runLighthouse(targetUrl, chromePath, "warm"));
        lighthouse[name] = {
          url: targetUrl,
          warmCacheMode:
            "warm-server-with-lighthouse-disable-storage-reset (fresh Chrome profile per CLI invocation; true warm browser HTTP cache is measured in webVitals.warm)",
          cold,
          warm,
        };
      }
    }

    const load100x5 = await run100x5Load(origin);

    function median(values) {
      if (!values.length) return Number.NaN;
      const s = [...values].sort((a, b) => a - b);
      const mid = Math.floor(s.length / 2);
      return s.length % 2 === 1 ? s[mid] : Number(((s[mid - 1] + s[mid]) / 2).toFixed(4));
    }

    // Fail-closed CINE-027 budget evaluation using 6-run medians (per Lighthouse lab best practice)
    // while recording raw min/max alongside every run.
    const budgetThresholds = {
      minLighthousePerformance: 90,
      maxLcpMs: 2500,
      maxCls: 0.1,
      maxInpMs: 200,
      minLoadRooms: 100,
      minLoadGuestsPerRoom: 5,
      maxStateEventP95Ms: 2000,
      maxErrorRatePct: 1,
    };
    const budgetViolations = [];
    const budgetSummary = {};
    if (!opts.skipLighthouse) {
      for (const [key, routePath] of [
        ["discovery", "/"],
        ["roomEntry", "/cinematch/room"],
      ]) {
        const lhRuns = [...(lighthouse[key]?.cold ?? []), ...(lighthouse[key]?.warm ?? [])];
        const wvRuns = [...(webVitals[key]?.cold ?? []), ...(webVitals[key]?.warm ?? [])];
        if (lhRuns.length !== 6 || lhRuns.some((r) => !r.ok)) {
          budgetViolations.push(`${routePath}: incomplete or failed Lighthouse runs`);
          continue;
        }
        const medPerf = median(lhRuns.map((r) => r.performanceScore));
        const medLcp = median(lhRuns.map((r) => r.lcpMs));
        const medCls = median(lhRuns.map((r) => r.cls));
        const maxInp = wvRuns.length ? Math.max(...wvRuns.map((r) => r.inpMs)) : Number.NaN;
        budgetSummary[routePath] = {
          medianPerformance: medPerf,
          minPerformance: Math.min(...lhRuns.map((r) => r.performanceScore)),
          medianLcpMs: medLcp,
          maxLcpMs: Math.max(...lhRuns.map((r) => r.lcpMs)),
          medianCls: medCls,
          maxCls: Math.max(...lhRuns.map((r) => r.cls)),
          maxInpMs: maxInp,
        };
        if (!Number.isFinite(medPerf) || medPerf < budgetThresholds.minLighthousePerformance) {
          budgetViolations.push(`${routePath}: medianPerformance ${medPerf} < ${budgetThresholds.minLighthousePerformance}`);
        }
        if (!Number.isFinite(medLcp) || medLcp > budgetThresholds.maxLcpMs) {
          budgetViolations.push(`${routePath}: medianLcpMs ${medLcp} > ${budgetThresholds.maxLcpMs}`);
        }
        if (!Number.isFinite(medCls) || medCls > budgetThresholds.maxCls) {
          budgetViolations.push(`${routePath}: medianCls ${medCls} > ${budgetThresholds.maxCls}`);
        }
        if (!Number.isFinite(maxInp) || maxInp > budgetThresholds.maxInpMs) {
          budgetViolations.push(`${routePath}: maxInpMs ${maxInp} > ${budgetThresholds.maxInpMs}`);
        }
      }
    }
    if (load100x5.rooms < budgetThresholds.minLoadRooms) {
      budgetViolations.push(`load.rooms ${load100x5.rooms} < ${budgetThresholds.minLoadRooms}`);
    }
    if (load100x5.guestsPerRoom < budgetThresholds.minLoadGuestsPerRoom) {
      budgetViolations.push(`load.guestsPerRoom ${load100x5.guestsPerRoom} < ${budgetThresholds.minLoadGuestsPerRoom}`);
    }
    if (load100x5.latencyMs.allStateEvents.p95 > budgetThresholds.maxStateEventP95Ms) {
      budgetViolations.push(`load.p95 ${load100x5.latencyMs.allStateEvents.p95} > ${budgetThresholds.maxStateEventP95Ms}`);
    }
    if (load100x5.errorRatePct > budgetThresholds.maxErrorRatePct) {
      budgetViolations.push(`load.errorRatePct ${load100x5.errorRatePct} > ${budgetThresholds.maxErrorRatePct}`);
    }
    const budgetEvaluation = {
      status: !opts.skipLighthouse && budgetViolations.length === 0 ? "PASS" : "FAIL",
      thresholds: budgetThresholds,
      routes: budgetSummary,
      violations: opts.skipLighthouse ? ["Lighthouse skipped"] : budgetViolations,
    };

    const output = {
      label: opts.label,
      timestampUtc: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        cpuModel: os.cpus()[0]?.model ?? "unknown",
        totalMemGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
        chromeExecutable: path.basename(chromePath),
        buildMode: "next build + next start (production, offline deterministic mock-tmdb.cjs, SQLite local store)",
      },
      bundle,
      webVitals,
      lighthouse,
      load100x5,
      budgetEvaluation,
      observabilitySampleLines: obsLines.slice(0, 20),
    };

    fs.mkdirSync(path.dirname(opts.out), { recursive: true });
    fs.writeFileSync(opts.out, JSON.stringify(output, null, 2), "utf8");
    console.log("WROTE " + opts.out);
    console.log(
      "BUNDLE_JS_GZIP=" +
        bundle.jsTotalGzipBytes +
        " RAW=" +
        bundle.jsTotalRawBytes +
        " CHUNKS=" +
        bundle.jsChunkCount
    );
    console.log(
      "LOAD_100x5=" +
        JSON.stringify({
          wallMs: load100x5.wallMs,
          matchedRooms: load100x5.matchedRooms,
          errorRatePct: load100x5.errorRatePct,
          p95AllMs: load100x5.latencyMs.allStateEvents.p95,
          p95VoteMs: load100x5.latencyMs.vote.p95,
          peakConcurrency: load100x5.peakInFlightRequests,
          obsSamplesCaptured: obsLines.length,
        })
    );
    if (!opts.skipLighthouse) {
      for (const [k, v] of Object.entries(lighthouse)) {
        const scores = [...v.cold, ...v.warm].map((x) =>
          x.ok ? `${x.performanceScore}(LCP=${x.lcpMs},CLS=${x.cls},TBT=${x.tbtMs})` : `ERR(${x.status})`
        );
        console.log(`LH_${k.toUpperCase()}=` + scores.join(" | "));
      }
    }
  } finally {
    if (process.platform === "win32") {
      spawnSync("taskkill.exe", ["/PID", String(server.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      server.kill("SIGTERM");
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
