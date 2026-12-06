/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { CANDIDATE_SHA, readOutboxMetrics, runGateSequence, decideVerdict, authorize, verifyLivePR, configureStaging, observeLine, readBrowserReport, stableWorkload, verifiedCleanup } =
  require("./qualification.cjs");

const sha = "ac3c72101118ec07c8314dff52010c65dc1de0e4";
const dispatch = {
  GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REPOSITORY: "KaisAbiyyi/cinemania",
  GITHUB_REF: "refs/heads/main", GITHUB_RUN_ATTEMPT: "1", DISPATCH_SHA: sha,
  DISPATCH_PROJECT: "dmrbticnsczhyaiftrar", DISPATCH_EXCLUSIVE: "true", DISPATCH_MODE: "gate-a-only",
};

test("only a fresh main dispatch can authorize the exact candidate and exclusive project", () => {
  assert.doesNotThrow(() => authorize(dispatch));
  for (const [key, value] of Object.entries({
    GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "test/fork", GITHUB_REF: "refs/tags/main",
    GITHUB_RUN_ATTEMPT: "2", DISPATCH_SHA: "a".repeat(40), DISPATCH_PROJECT: "other",
    DISPATCH_EXCLUSIVE: "false", DISPATCH_MODE: "resume",
  })) assert.throws(() => authorize({ ...dispatch, [key]: value }), /^Error: DISPATCH_/);
});

test("full mode is refused by the consent step itself, before any staging step, whatever else is valid", () => {
  assert.throws(() => authorize({ ...dispatch, DISPATCH_MODE: "full" }), /^Error: FULL_MODE_NOT_ADMITTED$/);
  for (const mode of ["preflight", "cold-start-probe", "gate-a-only", "gate-c-chromium", "gate-c-firefox", "gate-c-webkit", "aggregate"]) {
    assert.doesNotThrow(() => authorize({ ...dispatch, DISPATCH_MODE: mode }));
  }
  // aggregate touches no staging and needs no exclusive window; every staged mode still does
  assert.doesNotThrow(() => authorize({ ...dispatch, DISPATCH_MODE: "aggregate", DISPATCH_EXCLUSIVE: "false" }));
  for (const mode of ["gate-c-chromium", "gate-c-webkit"]) {
    assert.throws(() => authorize({ ...dispatch, DISPATCH_MODE: mode, DISPATCH_EXCLUSIVE: "false" }), /^Error: DISPATCH_CONSENT_REFUSED$/);
  }
  assert.throws(() => authorize({ ...dispatch, DISPATCH_MODE: "aggregate", DISPATCH_SHA: "a".repeat(40) }), /^Error: DISPATCH_CONSENT_REFUSED$/);
  // An invalid request still reports the consent failure first; only a fully consented full request reports the guard.
  assert.throws(() => authorize({ ...dispatch, DISPATCH_MODE: "full", DISPATCH_EXCLUSIVE: "false" }), /^Error: DISPATCH_CONSENT_REFUSED$/);
});

test("Gate B requires a first-attempt main dispatch with the exact candidate and exclusive consent", () => {
  const gateB = { ...dispatch, DISPATCH_MODE: "gate-b-only" };
  assert.doesNotThrow(() => authorize(gateB));
  for (const [key, value] of Object.entries({
    GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "test/fork",
    GITHUB_REF: "refs/heads/feature/gh84-gate-b-admission-draft", GITHUB_RUN_ATTEMPT: "2",
  })) assert.throws(() => authorize({ ...gateB, [key]: value }), /^Error: DISPATCH_CONTEXT_REFUSED$/);
  for (const [key, value] of Object.entries({
    DISPATCH_SHA: "a".repeat(40), DISPATCH_PROJECT: "other", DISPATCH_EXCLUSIVE: "false",
  })) assert.throws(() => authorize({ ...gateB, [key]: value }), /^Error: DISPATCH_CONSENT_REFUSED$/);
});

test("missing or multiline credentials fail before touching disk", () => {
  assert.throws(() => configureStaging("/unused", { SUPABASE_PG_PASSWORD: "test\nNO" }),
    /STAGING_CONFIGURATION_MISSING/);
});

function browserReport({ status = "passed", expectedStatus = "passed", duplicates = false, delta = -19 } = {}) {
  const test = { projectName: "webkit", status: status === "passed" ? "expected" : "unexpected", expectedStatus,
    results: [{ status, attachments: [{ name: "convergence-evidence.json", body: Buffer.from(JSON.stringify({
      expectedVersion: 7,
      clients: [{ hintDelivered: true, snapshotReadAtVersion: true, snapshotStartedAfterHint: delta >= 0, hintToSnapshotStartMs: delta,
        hintAfterAnchorMs: 42, snapshotStartAfterAnchorMs: 23, renderedAfterAnchorMs: 61, token: "hidden" }],
    })).toString("base64") }] }],
  };
  return { errors: [], suites: [{ specs: [{ title: "target", tests: duplicates ? [test, test] : [test] }] }] };
}

test("restricts the browser inventory and retains frame/GET ordering independently", () => {
  const result = readBrowserReport(browserReport(), { webkit: ["target"] });
  assert.equal(result.valid, true);
  assert.deepEqual(result.counts.webkit, { selected: 1, passed: 1 });
  assert.deepEqual(result.convergence[0].clients[0], { hint: true, snapshot: true, snapshotStartedAfterHint: false,
    hintAfterAnchorMs: 42, snapshotStartAfterAnchorMs: 23, renderedAfterAnchorMs: 61 });
  assert.equal(JSON.stringify(result).includes("hidden"), false);
  for (const [delta, observed] of [[8, true], [0, null]]) {
    const timing = readBrowserReport(browserReport({ delta }), { webkit: ["target"] });
    assert.equal(timing.convergence[0].clients[0].snapshotStartedAfterHint, observed);
  }
  assert.equal(readBrowserReport(browserReport({ status: "skipped" }), { webkit: ["target"] }).valid, false);
  assert.equal(readBrowserReport(browserReport({ expectedStatus: "failed" }), { webkit: ["target"] }).valid, false);
  assert.equal(readBrowserReport(browserReport({ duplicates: true }), { webkit: ["target"] }).valid, false);
  assert.equal(readBrowserReport(browserReport(), { webkit: ["different"] }).valid, false);
});

test("only known fields survive supervisor log capture and the first failure sticks", () => {
  const state = {};
  const at = "2026-11-23T12:00:00.000Z";
  observeLine(state, "postgres://test:should-not-leak@localhost");
  observeLine(state, "CINE026_HOSTED_FAILURE " + JSON.stringify({ phase: "monitor", code: "ECONNRESET",
    at, primary: true, raw: "should-not-leak" }));
  observeLine(state, "CINE026_HOSTED_FAILURE " + JSON.stringify({ phase: "cleanup_audit", code: "CLEANUP_UNCONFIRMED", at }));
  observeLine(state, "CINE026_WORKER_RECOVERY " + JSON.stringify({ appCommit: sha, versions: [6, 7],
    receiptToPrivateHintMs: [5, 7], receiptToDurableReadbackMs: [8, 9], token: "should-not-leak" }));
  assert.deepEqual(state.firstFailure, { phase: "monitor", code: "ECONNRESET", at });
  assert.deepEqual(state.worker.versions, [6, 7]);
  assert.equal(JSON.stringify(state).includes("should-not-leak"), false);
});

test("step 8 diagnostics are carried as enumerated statuses and integers, and dropped, never fatal, when malformed", () => {
  const state = {};
  observeLine(state, "CINE026_STEP8_WARMUP " + JSON.stringify({ routeStatus: 401, routeMs: 5400, readStatus: 200, readMs: 310, cookie: "should-not-leak" }));
  observeLine(state, "CINE026_STEP8_FIRST " + JSON.stringify({ status: null, ms: null, hintReceived: false, url: "should-not-leak" }));
  assert.deepEqual(state.step8, {
    warmup: { routeStatus: 401, routeMs: 5400, readStatus: 200, readMs: 310 },
    first: { status: null, ms: null, hintReceived: false },
  });
  observeLine(state, "CINE026_STEP8_FIRST " + JSON.stringify({ status: 200, ms: 480, hintReceived: false }));
  assert.deepEqual(state.step8.first, { status: 200, ms: 480, hintReceived: false });
  assert.equal(JSON.stringify(state).includes("should-not-leak"), false);

  // Malformed values never replace what was read and never throw.
  for (const bad of [{ routeStatus: 99, routeMs: 1, readStatus: 200, readMs: 1 }, { routeStatus: 401, routeMs: -1, readStatus: 200, readMs: 1 },
    { routeStatus: 401, routeMs: 1.5, readStatus: 200, readMs: 1 }, { routeStatus: "401", routeMs: 1, readStatus: 200, readMs: 1 }, null]) {
    observeLine(state, "CINE026_STEP8_WARMUP " + JSON.stringify(bad));
  }
  for (const bad of [{ status: 200, ms: 1, hintReceived: true }, { status: 700, ms: 1, hintReceived: false }, { status: 200, ms: -3, hintReceived: false }, {}]) {
    observeLine(state, "CINE026_STEP8_FIRST " + JSON.stringify(bad));
  }
  assert.equal(state.step8.warmup.routeMs, 5400);
  assert.deepEqual(state.step8.first, { status: 200, ms: 480, hintReceived: false });
  observeLine(state, "CINE026_STEP8_WARMUP not-json");
  const none = {};
  observeLine(none, "CINE026_STEP8_WARMUP " + JSON.stringify({ routeStatus: 401 }));
  assert.equal("step8" in none, false);
});

test("transport diagnostics are rebuilt from fixed enumerations and reject malformed or leaking input", () => {
  const good = {
    http: { count: 8, okCount: 8, nonOkCount: 0, maxMs: 410, over1000Ms: 0, over1400Ms: 0 },
    outcomes: { marked: 8, retry_scheduled: 1, deferred: 3, permanent_rejection: 0 },
    failures: [{ category: "client_deadline", code: null, phase: "request_written_awaiting_response", ms: 1502, version: 8,
      startedAt: "2026-11-24T00:00:01.000Z", httpResponseReceived: false, url: "https://should-not-leak.invalid",
      outbox: [{ outcome: "retry_scheduled", attempt: 1, count: 1, observedAfterFailureMs: 100, room: "should-not-leak" }] }],
    omittedFailures: 0, token: "should-not-leak",
  };
  const state = {};
  observeLine(state, "CINE026_TRANSPORT_DIAGNOSTICS " + JSON.stringify(good));
  assert.equal(state.transport.failures[0].category, "client_deadline");
  assert.equal(JSON.stringify(state).includes("should-not-leak"), false);
  const bad = { ...good, failures: [{ ...good.failures[0], category: "https://should-not-leak.invalid" }] };
  const rejected = {};
  observeLine(rejected, "CINE026_TRANSPORT_DIAGNOSTICS " + JSON.stringify(bad));
  assert.equal(rejected.transport, undefined);
  assert.equal(JSON.stringify(rejected).includes("should-not-leak"), false);
});

test("connection-reuse diagnostics are carried when valid and dropped, never fatal, when malformed", () => {
  const bucket = (n, maxMs) => ({ count: n, maxMs, over500Ms: 0, maxSinceLastUseMs: 0 });
  const base = {
    http: { count: 3, okCount: 3, nonOkCount: 0, maxMs: 450, over1000Ms: 0, over1400Ms: 0 },
    outcomes: { marked: 3, retry_scheduled: 1, deferred: 0, permanent_rejection: 0 },
    failures: [{ category: "client_deadline", code: null, phase: "request_written_awaiting_response", ms: 1502, version: 4,
      startedAt: "2026-11-24T00:00:01.000Z", httpResponseReceived: false, outbox: [],
      connection: { reuse: "reused", ageMs: 41000, sinceLastUseMs: 9000, address: "should-not-leak" } }],
    omittedFailures: 0,
    connections: { new: bucket(1, 300), reused: { ...bucket(2, 450), maxSinceLastUseMs: 9000 }, unobserved: bucket(0, 0), socket: "should-not-leak" },
  };
  const state = {};
  observeLine(state, "CINE026_TRANSPORT_DIAGNOSTICS " + JSON.stringify(base));
  assert.deepEqual(state.transport.failures[0].connection, { reuse: "reused", ageMs: 41000, sinceLastUseMs: 9000 });
  assert.deepEqual(Object.keys(state.transport.connections).sort(), ["new", "reused", "unobserved"]);
  assert.equal(state.transport.connections.reused.maxSinceLastUseMs, 9000);
  assert.equal(JSON.stringify(state).includes("should-not-leak"), false);

  // A malformed add-on is dropped; the gate-relevant counters and failures are still read.
  const damaged = { ...base, connections: { new: { count: -1 } },
    failures: [{ ...base.failures[0], connection: { reuse: "https://should-not-leak.invalid", ageMs: "x" } }] };
  const kept = {};
  observeLine(kept, "CINE026_TRANSPORT_DIAGNOSTICS " + JSON.stringify(damaged));
  assert.equal(kept.transport.failures.length, 1);
  assert.equal("connection" in kept.transport.failures[0], false);
  assert.equal("connections" in kept.transport, false);
  assert.equal(JSON.stringify(kept).includes("should-not-leak"), false);

  // A candidate that predates these fields keeps working unchanged.
  const { connections, ...legacy } = base;
  legacy.failures = [{ ...base.failures[0], connection: undefined }];
  const old = {};
  observeLine(old, "CINE026_TRANSPORT_DIAGNOSTICS " + JSON.stringify(legacy));
  assert.equal(old.transport.failures.length, 1);
  assert.equal("connections" in old.transport, false);
});

test("an unacknowledged release, stranded process or missing evidence never passes cleanup", () => {
  const zero = keys => Object.fromEntries(keys.split(" ").map(key => [key, 0]));
  const metrics = { leaseRelease: "released", cleanupVerified: true,
    counts: zero("capacity escapedReset checkedOutReset idleReset lockTimeout providerTransport providerStatus"),
    peaks: zero("pending poison retries oldest_pending_ms advisory_waiters idle_transactions other_role_sessions"),
    final: zero("rooms participants votes events pending poison retries oldest_pending_ms advisory_locks advisory_waiters idle_transactions other_role_sessions other_role_nonidle_sessions") };
  const state = { exitCode: 0, terminalMilestone: true, transport: { http: { okCount: 1, nonOkCount: 0 }, failures: [], omittedFailures: 0 } };
  observeLine(state, "CINE026_HOSTED_METRICS " + JSON.stringify(metrics));
  assert.equal(stableWorkload(state), true);
  assert.equal(verifiedCleanup({ ...state, remainingProcesses: true }), false);
  assert.equal(verifiedCleanup({ ...state, metrics: { ...metrics, leaseRelease: "verified_absent" } }), false);
  assert.equal(verifiedCleanup({ ...state, metrics: { ...metrics, final: {} } }), false);
  assert.equal(stableWorkload({ ...state, metrics: { ...metrics, counts: { ...metrics.counts, capacity: 1 } } }), false);
});

test("candidate compare lookup uses the runner token without redirects and accepts only commits merged on main", async () => {
  const identical = { status: "identical", base_commit: { sha }, merge_base_commit: { sha } };
  const request = async (url, options) => {
    assert.equal(url, "https://api.github.com/repos/KaisAbiyyi/cinemania/compare/" + sha + "...main");
    assert.equal(options.headers.authorization, "Bearer test-token");
    assert.equal(options.redirect, "error");
    return { ok: true, json: async () => identical };
  };
  assert.equal(CANDIDATE_SHA, sha);
  await assert.doesNotReject(() => verifyLivePR("test-token", request));
  await assert.doesNotReject(() => verifyLivePR("test-token", async () => ({
    ok: true, json: async () => ({ status: "ahead", base_commit: { sha }, merge_base_commit: { sha } }),
  })));
  await assert.rejects(() => verifyLivePR("test-token", async () => ({
    ok: true, json: async () => ({ status: "diverged", base_commit: { sha }, merge_base_commit: { sha: "0".repeat(40) } }),
  })), /PR_CANDIDATE_MISMATCH/);
  await assert.rejects(() => verifyLivePR("test-token", async () => ({
    ok: true, json: async () => ({ status: "behind", base_commit: { sha }, merge_base_commit: { sha: "0".repeat(40) } }),
  })), /PR_CANDIDATE_MISMATCH/);
  await assert.rejects(() => verifyLivePR("test-token", async () => ({
    ok: true, json: async () => ({ status: "ahead", base_commit: { sha: "0".repeat(40) }, merge_base_commit: { sha } }),
  })), /PR_CANDIDATE_MISMATCH/);
  await assert.rejects(() => verifyLivePR("test-token", async () => ({
    ok: true, json: async () => ({ status: "ahead", base_commit: { sha }, merge_base_commit: { sha: "0".repeat(40) } }),
  })), /PR_CANDIDATE_MISMATCH/);
  await assert.rejects(() => verifyLivePR("", request), /PR_LOOKUP_TOKEN_MISSING/);
  await assert.rejects(() => verifyLivePR("test-token", async () => ({ ok: false, status: 403 })),
    /PR_LOOKUP_HTTP_403/);
  await assert.rejects(() => verifyLivePR("test-token", async () => { throw new Error("network"); }),
    /PR_LOOKUP_TRANSPORT_FAILED/);
});

test("CINE063_OUTBOX_METRICS are sanitized fail-closed, surfaced in summary without breaking aggregate, and never leak raw strings (GH-63 Phase B)", () => {
  const { summarize } = require("./qualification.cjs");
  const { REQUIRED } = require("./aggregate.cjs");
  const { createOutboxMetricsCollector } = require("../cine026/outbox-metrics.cjs");

  const collector = createOutboxMetricsCollector();
  collector.recordLockFailure(2);
  collector.recordProviderFailure("transport", 1);
  collector.observeDbSample({ pending: 1, oldestPendingMs: 420, retryCount: 1, poisonCount: 0 }, 1000);
  collector.observeDbSample({ pending: 0, oldestPendingMs: 0, retryCount: 1, poisonCount: 0 }, 1300);
  collector.recordPrivateWsLatency([42.5, 65.25, 110.5], { uiPollFallbackUsed: false, appHttpReadsDuringWindow: 0 });
  const rawFromCollector = { ...collector.summary(), secret: "should-not-leak", url: "https://should-not-leak.invalid" };

  const state = {};
  observeLine(state, "CINE063_OUTBOX_METRICS " + JSON.stringify(rawFromCollector));
  assert.deepEqual(state.outboxMetrics, {
    lock_failures: 2,
    provider_failures: { total: 1, transport: 1, status: 0, authorization: 0, rejected: 0 },
    oldest_pending_ms: { peak: 420, final: 0 },
    continuous_pending_ms: { peak: 0, final: 0 },
    retry_count: { peak: 1, final: 1 },
    poison_count: { peak: 0, final: 0 },
    db_samples: 2,
    private_ws_delivery_latency_ms: {
      transport: "private_websocket",
      uiPollFallbackUsed: false,
      appHttpReadsDuringWindow: 0,
      samples: 3,
      min: 42.5,
      p50: 65.25,
      p95: 110.5,
      p99: 110.5,
      max: 110.5,
    },
  });
  assert.equal(JSON.stringify(state.outboxMetrics).includes("should-not-leak"), false);
  assert.equal("transport" in state.outboxMetrics, false, "nested transport sub-object is dropped in favor of CINE026_TRANSPORT_DIAGNOSTICS");

  // Null latency is allowed (e.g. partial/pre-latency snapshot).
  assert.equal(readOutboxMetrics({ ...state.outboxMetrics, private_ws_delivery_latency_ms: null })?.private_ws_delivery_latency_ms, null);

  // Malformed payloads are rejected fail-closed and never overwrite previously captured valid metrics.
  const valid = state.outboxMetrics;
  for (const bad of [
    null,
    [],
    { ...valid, lock_failures: -1 },
    { ...valid, lock_failures: "2" },
    { ...valid, provider_failures: { total: 9, transport: 1, status: 0, authorization: 0, rejected: 0 } },
    { ...valid, oldest_pending_ms: { peak: 10, final: 20 } },
    { ...valid, continuous_pending_ms: { peak: -1, final: 0 } },
    { ...valid, retry_count: { peak: 1.5, final: 1 } },
    { ...valid, poison_count: { peak: 0, final: 1 } },
    { ...valid, db_samples: -1 },
    { ...valid, private_ws_delivery_latency_ms: { ...valid.private_ws_delivery_latency_ms, transport: "ui_poll" } },
    { ...valid, private_ws_delivery_latency_ms: { ...valid.private_ws_delivery_latency_ms, uiPollFallbackUsed: "false" } },
    { ...valid, private_ws_delivery_latency_ms: { ...valid.private_ws_delivery_latency_ms, samples: 0 } },
    { ...valid, private_ws_delivery_latency_ms: { ...valid.private_ws_delivery_latency_ms, p50: 999 } },
    { ...valid, private_ws_delivery_latency_ms: { ...valid.private_ws_delivery_latency_ms, min: -1 } },
  ]) {
    assert.equal(readOutboxMetrics(bad), null, "expected null for malformed " + JSON.stringify(bad));
    observeLine(state, "CINE063_OUTBOX_METRICS " + JSON.stringify(bad));
  }
  observeLine(state, "CINE063_OUTBOX_METRICS not-json");
  assert.deepEqual(state.outboxMetrics, valid, "malformed lines must not clobber valid outbox metrics");

  const summary = summarize({
    candidate: sha, mode: "gate-b-only", preflight: { status: "PASS" },
    gates: { A: "NOT RUN", B: "PASS", C: "NOT RUN", D: "PASS" },
    verdict: REQUIRED["gate-b-only"].verdict,
    workload: [{ gate: "B", exitCode: 0, outboxMetrics: valid }],
  });
  assert.match(summary, /Verdict: WARM-PATH GATE B ONLY PASSED; COLD-PATH NOT QUALIFIED/);
  assert.match(summary, /CINE063_OUTBOX_METRICS.*lock_failures=2.*provider_failures=1.*oldest_pending_ms peak=420.*continuous_pending_ms peak=0.*retry_count peak=1.*poison_count peak=0.*private_ws_delivery_latency_ms p50=65\.25 p95=110\.5 p99=110\.5 max=110\.5 ms/);
});

const readyWarmup = () => ({ status: "READY", requests: [], cleanup: { leaseRelease: "released", readback: "PASS" } });
const freshEvidence = (mode, preflight = "PASS") => ({ mode, preflight: { status: preflight },
  gates: { A: "NOT RUN", B: "NOT RUN", C: "NOT RUN", D: "NOT RUN" }, workload: [],
  ...(mode === "gate-a-only" || mode === "full" || mode === "gate-b-only" || mode.startsWith("gate-c-") ? { warmup: readyWarmup() } : {}) });
const GATE_A_VERDICT = "WARM-PATH GATE A ONLY PASSED; COLD-PATH NOT QUALIFIED";
const FULL_VERDICT = "WARM-PATH ACCEPTANCE: ALL GATES PASSED; COLD-PATH RECOVERY NOT QUALIFIED";
const recorder = failAt => {
  const calls = [];
  const run = async (gate, browser) => { calls.push(gate + (browser ? ":" + browser : "")); return calls.length !== failAt; };
  return { calls, run };
};

test("gate-a-only is an authorized mode, and unknown modes remain refused", () => {
  assert.doesNotThrow(() => authorize({ ...dispatch, DISPATCH_MODE: "gate-a-only" }));
  assert.throws(() => authorize({ ...dispatch, DISPATCH_MODE: "gate-a" }), /^Error: DISPATCH_CONSENT_REFUSED$/);
  assert.throws(() => authorize({ ...dispatch, DISPATCH_MODE: "gate-a-only", DISPATCH_EXCLUSIVE: "false" }), /^Error: DISPATCH_/);
  assert.throws(() => authorize({ ...dispatch, DISPATCH_MODE: "gate-a-only", DISPATCH_SHA: "a".repeat(40) }), /^Error: DISPATCH_/);
});

test("a fully passing Gate A under gate-a-only never dispatches Gate B or C", async () => {
  const { calls, run } = recorder(0);
  const evidence = freshEvidence("gate-a-only");
  await runGateSequence("gate-a-only", run, evidence);
  assert.deepEqual(calls, ["A:chromium", "A:firefox", "A:webkit"]);
  assert.deepEqual(evidence.gates, { A: "PASS", B: "NOT RUN", C: "NOT RUN", D: "NOT RUN" });
  evidence.gates.D = "PASS";
  assert.equal(decideVerdict(evidence, false), GATE_A_VERDICT);
});

test("full mode still proceeds from Gate A to B and C, and only then reports complete acceptance", async () => {
  const { calls, run } = recorder(0);
  const evidence = freshEvidence("full");
  await runGateSequence("full", run, evidence);
  assert.deepEqual(calls, ["A:chromium", "A:firefox", "A:webkit", "B", "C"]);
  evidence.gates.D = "PASS";
  assert.equal(decideVerdict(evidence, false), FULL_VERDICT);
});

test("a gate-c mode runs only its own browser's 13 source-bound cases and reports only its scoped verdict", async () => {
  const { titles } = { titles: require("./qualification.cjs").modePlan("gate-c-chromium")[0].targets };
  assert.equal(titles.length, 13);
  for (const [mode, browser] of [["gate-c-chromium", "chromium"], ["gate-c-firefox", "firefox"], ["gate-c-webkit", "webkit"]]) {
    const seen = [];
    const evidence = freshEvidence(mode);
    await runGateSequence(mode, async (gate, b, targets) => { seen.push([gate, b, targets]); return true; }, evidence);
    assert.deepEqual(seen, [["C", browser, titles]]);
    assert.deepEqual(evidence.gates, { A: "NOT RUN", B: "NOT RUN", C: "PASS", D: "NOT RUN" });
    assert.equal(decideVerdict(evidence, false), "HOLD", "Gate D is required");
    evidence.gates.D = "PASS";
    assert.equal(decideVerdict(evidence, false), "WARM-PATH GATE C " + browser.toUpperCase() + " ONLY PASSED; COLD-PATH NOT QUALIFIED");
    assert.equal(decideVerdict({ ...evidence, gates: { ...evidence.gates, A: "PASS" } }, false), "HOLD", "another gate running is not scoped");
    assert.equal(decideVerdict({ ...evidence, warmup: undefined }, false), "HOLD", "an unwarmed run is never a pass");
    const failed = freshEvidence(mode);
    await runGateSequence(mode, async () => false, failed);
    failed.gates.D = "PASS";
    assert.equal(failed.gates.C, "FAIL");
    assert.equal(decideVerdict(failed, false), "HOLD");
  }
  const b = freshEvidence("gate-b-only");
  const calls = [];
  await runGateSequence("gate-b-only", async (gate, browser) => { calls.push([gate, browser]); return true; }, b);
  assert.deepEqual(calls, [["B", undefined]]);
  b.gates.D = "PASS";
  assert.equal(decideVerdict(b, false), "WARM-PATH GATE B ONLY PASSED; COLD-PATH NOT QUALIFIED");
});

test("a per-browser Gate C workload needs complete case progress exactly like Gate A", () => {
  const { workloadPasses } = require("./qualification.cjs");
  const stable = { exitCode: 0, terminalMilestone: true, metrics: { leaseRelease: "released", cleanupVerified: true,
    final: Object.fromEntries("rooms participants votes events pending poison retries oldest_pending_ms advisory_locks advisory_waiters idle_transactions other_role_sessions other_role_nonidle_sessions".split(" ").map(k => [k, 0])),
    counts: Object.fromEntries("capacity escapedReset checkedOutReset idleReset lockTimeout providerTransport providerStatus".split(" ").map(k => [k, 0])),
    peaks: {} }, transport: { http: { okCount: 1, nonOkCount: 0 }, outcomes: { marked: 1, retry_scheduled: 0, permanent_rejection: 0 }, failures: [], omittedFailures: 0 },
  progress: { sampleCount: 1, dispatched: { lowerBound: 1 }, retried: { lowerBound: 0 }, reporter: { total: null, rejected: 0 }, cases: [], runEnd: null } };
  assert.equal(workloadPasses("C", stable, { valid: true }), true, "the refused all-browser Gate C keeps its old rule");
  assert.equal(workloadPasses("C", stable, { valid: true }, 13), false, "a per-browser selection without progress never passes");
});

test("a Gate A failure stops execution before later browsers and never passes", async () => {
  for (const mode of ["gate-a-only", "full"]) {
    const { calls, run } = recorder(2);
    const evidence = freshEvidence(mode);
    await runGateSequence(mode, run, evidence);
    assert.deepEqual(calls, ["A:chromium", "A:firefox"]);
    assert.deepEqual(evidence.gates, { A: "FAIL", B: "NOT RUN", C: "NOT RUN", D: "NOT RUN" });
    evidence.gates.D = "PASS";
    assert.equal(decideVerdict(evidence, false), "HOLD");
  }
});

test("unconfirmed cleanup, setup failure, interruption or missing workload keep gate-a-only on HOLD", async () => {
  const { run } = recorder(0);
  const passed = () => ({ ...freshEvidence("gate-a-only") });
  const evidence = passed();
  await runGateSequence("gate-a-only", run, evidence);
  assert.equal(decideVerdict({ ...evidence, gates: { ...evidence.gates, D: "UNCONFIRMED" } }, false), "HOLD");
  assert.equal(decideVerdict({ ...evidence, gates: { ...evidence.gates, D: "NOT RUN" } }, false), "HOLD");
  const clean = { ...evidence, gates: { ...evidence.gates, D: "PASS" } };
  assert.equal(decideVerdict(clean, false), GATE_A_VERDICT);
  assert.equal(decideVerdict(clean, true), "HOLD");
  assert.equal(decideVerdict({ ...clean, failure: { phase: "qualification" } }, false), "HOLD");
  assert.equal(decideVerdict({ ...clean, preflight: { status: "FAIL" } }, false), "HOLD");
  // B or C ever running under the scoped mode cannot yield the scoped verdict.
  assert.equal(decideVerdict({ ...clean, gates: { ...clean.gates, B: "PASS" } }, false), "HOLD");
  assert.equal(decideVerdict(freshEvidence("preflight"), false), "READ-ONLY PREFLIGHT PASSED");
});

test("try numbers and second-try successes are carried when valid and dropped, never fatal, when malformed", () => {
  const failure = extra => ({ category: "client_deadline", code: null, phase: "request_written_awaiting_response", ms: 1501, version: 16,
    startedAt: "2026-12-04T14:02:25.739Z", httpResponseReceived: false, outbox: [], ...extra });
  const base = { http: { count: 3, okCount: 3, nonOkCount: 0, maxMs: 450, over1000Ms: 0, over1400Ms: 0 },
    outcomes: { marked: 3, retry_scheduled: 0, deferred: 0, permanent_rejection: 0 }, omittedFailures: 0 };
  const state = {};
  observeLine(state, "CINE026_TRANSPORT_DIAGNOSTICS " + JSON.stringify({ ...base, secondTryOk: 1, failures: [failure({ try: 1, socket: "should-not-leak" })] }));
  assert.equal(state.transport.failures[0].try, 1);
  assert.equal(state.transport.secondTryOk, 1);
  assert.equal(JSON.stringify(state).includes("should-not-leak"), false);
  const damaged = {};
  observeLine(damaged, "CINE026_TRANSPORT_DIAGNOSTICS " + JSON.stringify({ ...base, secondTryOk: -1, failures: [failure({ try: 3 })] }));
  assert.equal(damaged.transport.failures.length, 1);
  assert.equal("try" in damaged.transport.failures[0], false);
  assert.equal("secondTryOk" in damaged.transport, false);
  const legacy = {};
  observeLine(legacy, "CINE026_TRANSPORT_DIAGNOSTICS " + JSON.stringify({ ...base, failures: [failure({})] }));
  assert.equal(legacy.transport.failures.length, 1);
});

test("recovered-transport-v1: a failed publish attempt passes only when its version is marked in time and within the bound on count", () => {
  const { recoveredTransport, RECOVERY } = require("./qualification.cjs");
  const zero = keys => Object.fromEntries(keys.split(" ").map(key => [key, 0]));
  const metrics = { leaseRelease: "released", cleanupVerified: true,
    counts: zero("capacity escapedReset checkedOutReset idleReset lockTimeout providerTransport providerStatus"),
    peaks: zero("pending poison retries oldest_pending_ms advisory_waiters idle_transactions other_role_sessions"),
    final: zero("rooms participants votes events pending poison retries oldest_pending_ms advisory_locks advisory_waiters idle_transactions other_role_sessions other_role_nonidle_sessions") };
  const ok = { exitCode: 0, terminalMilestone: true, metrics, transport: { http: { okCount: 5, nonOkCount: 0 }, failures: [], omittedFailures: 0 } };
  const failure = markedAfter => ({ category: "client_deadline", code: null, phase: "request_written_awaiting_response", ms: 1501, version: 16,
    startedAt: null, httpResponseReceived: false,
    outbox: markedAfter === null ? [{ outcome: "retry_scheduled", attempt: 1, count: 1, observedAfterFailureMs: 100 }]
      : [{ outcome: "retry_scheduled", attempt: 1, count: 1, observedAfterFailureMs: 100 }, { outcome: "marked", attempt: 2, count: 1, observedAfterFailureMs: markedAfter }] });
  const run = (failures, { providerTransport = failures.length, providerStatus = 0, omittedFailures = 0, nonOkCount = 0 } = {}) => ({
    ...ok, metrics: { ...metrics, counts: { ...metrics.counts, providerTransport, providerStatus } },
    transport: { http: { okCount: 5, nonOkCount }, failures, omittedFailures } });

  assert.deepEqual(RECOVERY, { rule: "recovered-transport-v1", maxFailures: 3, maxRecoveryMs: 10_000 });
  assert.equal(stableWorkload(run([])), true, "no failure still passes");
  assert.equal(stableWorkload(run([failure(400)])), true);
  assert.deepEqual(recoveredTransport(run([failure(400), failure(2500)])), { count: 2, maxRecoveryMs: 2500, rule: "recovered-transport-v1" });
  assert.equal(stableWorkload(run([failure(10_000)])), true, "exactly at the bound");
  assert.equal(stableWorkload(run([failure(10_001)])), false, "one millisecond late");
  assert.equal(stableWorkload(run([failure(null)])), false, "never marked after the failure");
  assert.equal(stableWorkload(run([failure(400), failure(null)])), false, "one recovered does not excuse another");
  assert.equal(stableWorkload(run([failure(1), failure(1), failure(1)])), true, "three recovered failures");
  assert.equal(stableWorkload(run([failure(1), failure(1), failure(1), failure(1)])), false, "a fourth failure");
  // The supervisor count and the observed failures must agree, in both directions.
  assert.equal(stableWorkload(run([failure(400)], { providerTransport: 0 })), false);
  assert.equal(stableWorkload(run([failure(400)], { providerTransport: 2 })), false);
  assert.equal(stableWorkload(run([], { providerTransport: 1 })), false, "a counted failure with no record");
  // Zero tolerance elsewhere.
  assert.equal(stableWorkload(run([failure(400)], { providerStatus: 1 })), false);
  assert.equal(stableWorkload(run([failure(400)], { omittedFailures: 1 })), false);
  assert.equal(stableWorkload(run([failure(400)], { nonOkCount: 1 })), false);
  assert.equal(stableWorkload({ ...run([failure(400)]), executionTimedOut: true }), false);
});

test("recovered-transport-v1 is defensive on raw in-memory input: malformed evidence is not recovered and never throws (GH-101 N1)", () => {
  const { recoveredTransport } = require("./qualification.cjs");
  const step = (extra = {}) => ({ outcome: "marked", attempt: 2, count: 1, observedAfterFailureMs: 100, ...extra });
  const failure = outbox => ({ category: "client_deadline", phase: "request_written_awaiting_response", ms: 1501, version: 16, outbox });
  const run = failures => ({ metrics: { counts: { providerTransport: failures.length } }, transport: { failures, omittedFailures: 0 } });
  assert.deepEqual(recoveredTransport(run([failure([step()])])), { count: 1, maxRecoveryMs: 100, rule: "recovered-transport-v1" });
  for (const bad of [-1, Number.NaN, Infinity, 1.5, "100", null, undefined, {}, []]) {
    assert.equal(recoveredTransport(run([failure([step({ observedAfterFailureMs: bad })])])), null, "observedAfterFailureMs " + String(bad));
  }
  // A malformed step beside a valid marked step is still malformed evidence.
  assert.equal(recoveredTransport(run([failure([step(), step({ observedAfterFailureMs: -5, outcome: "retry_scheduled" })])])), null);
  for (const bad of [undefined, null, "marked", 7, {}]) {
    assert.equal(recoveredTransport(run([{ ...failure([]), outbox: bad }])), null, "outbox " + JSON.stringify(bad));
  }
  assert.equal(recoveredTransport(run([failure([null])])), null);
  assert.equal(recoveredTransport(run([failure(["marked"])])), null);
  assert.equal(recoveredTransport(run([null])), null);
  assert.equal(recoveredTransport(run(["x"])), null);
  assert.equal(recoveredTransport({}), null);
  assert.equal(recoveredTransport({ transport: {} }), null);
  assert.equal(recoveredTransport(null), null);
  assert.equal(recoveredTransport(undefined), null);
});

test("recovered-transport-v1: one marked outcome per (room, version) resolves multiple failures sharing that key while enforcing F and R (GH-101 N3)", () => {
  const { createTransportDiagnostics } = require("../cine026/transport-diagnostics.cjs");
  const { recoveredTransport } = require("./qualification.cjs");
  const zero = keys => Object.fromEntries(keys.split(" ").map(key => [key, 0]));
  const baseMetrics = providerTransport => ({
    leaseRelease: "released", cleanupVerified: true,
    counts: { ...zero("capacity escapedReset checkedOutReset idleReset lockTimeout providerTransport providerStatus"), providerTransport },
    peaks: zero("pending poison retries oldest_pending_ms advisory_waiters idle_transactions other_role_sessions"),
    final: zero("rooms participants votes events pending poison retries oldest_pending_ms advisory_locks advisory_waiters idle_transactions other_role_sessions other_role_nonidle_sessions"),
  });

  function simulate(events) {
    let clock = 1_000;
    const diag = createTransportDiagnostics(() => clock);
    let transportFailures = 0;
    for (const ev of events) {
      clock = ev.at;
      if (ev.type === "fail") {
        transportFailures++;
        diag.observe("[CINEMATCH_REALTIME_ATTEMPT] " + JSON.stringify({
          kind: "transport", r: ev.r, v: ev.v, ms: 1501, startedAt: "2026-12-06T00:00:00.000Z",
          phase: "request_written_awaiting_response", category: "client_deadline", try: ev.try ?? 1,
        }));
      } else if (ev.type === "http") {
        diag.observe("[CINEMATCH_REALTIME_ATTEMPT] " + JSON.stringify({
          kind: "http", r: ev.r, v: ev.v, ms: 250, status: 202, try: ev.try ?? 2,
        }));
      } else if (ev.type === "outbox") {
        diag.observe("[CINEMATCH_REALTIME_OUTBOX] " + JSON.stringify({
          r: ev.r, v: ev.v, attempt: ev.attempt ?? 1, outcome: ev.outcome,
        }));
      }
    }
    const state = { exitCode: 0, terminalMilestone: true, metrics: baseMetrics(transportFailures) };
    observeLine(state, "CINE026_TRANSPORT_DIAGNOSTICS " + JSON.stringify(diag.summary()));
    return state;
  }

  // Two failures sharing (room, version=16) resolved by a single marked outcome within 10 s:
  // both are resolved and the first marked determines maxRecoveryMs (from the earliest failure).
  const twoShared = simulate([
    { at: 1_000, type: "fail", r: "0a1b2c3d", v: 16, try: 1 },
    { at: 1_200, type: "fail", r: "0a1b2c3d", v: 16, try: 1 },
    { at: 1_450, type: "http", r: "0a1b2c3d", v: 16, try: 2 },
    { at: 1_500, type: "outbox", r: "0a1b2c3d", v: 16, attempt: 1, outcome: "marked" },
    // A later duplicate marked for the same key does not override the first marked timing.
    { at: 20_000, type: "outbox", r: "0a1b2c3d", v: 16, attempt: 2, outcome: "marked" },
  ]);
  assert.deepEqual(recoveredTransport(twoShared), { count: 2, maxRecoveryMs: 500, rule: "recovered-transport-v1" });
  assert.equal(stableWorkload(twoShared), true);

  // Three failures sharing (room, version=16) resolved by one marked still pass (at F = 3).
  const threeShared = simulate([
    { at: 1_000, type: "fail", r: "0a1b2c3d", v: 16 },
    { at: 1_050, type: "fail", r: "0a1b2c3d", v: 16 },
    { at: 1_100, type: "fail", r: "0a1b2c3d", v: 16 },
    { at: 1_500, type: "http", r: "0a1b2c3d", v: 16, try: 2 },
    { at: 1_600, type: "outbox", r: "0a1b2c3d", v: 16, outcome: "marked" },
  ]);
  assert.deepEqual(recoveredTransport(threeShared), { count: 3, maxRecoveryMs: 600, rule: "recovered-transport-v1" });
  assert.equal(stableWorkload(threeShared), true);

  // Four failures sharing (room, version=16) resolved by one marked STILL FAIL (exceeds F = 3).
  const fourShared = simulate([
    { at: 1_000, type: "fail", r: "0a1b2c3d", v: 16 },
    { at: 1_010, type: "fail", r: "0a1b2c3d", v: 16 },
    { at: 1_020, type: "fail", r: "0a1b2c3d", v: 16 },
    { at: 1_030, type: "fail", r: "0a1b2c3d", v: 16 },
    { at: 1_400, type: "http", r: "0a1b2c3d", v: 16, try: 2 },
    { at: 1_500, type: "outbox", r: "0a1b2c3d", v: 16, outcome: "marked" },
  ]);
  assert.equal(recoveredTransport(fourShared), null);
  assert.equal(stableWorkload(fourShared), false);

  // Two failures sharing (room, version=16) where the earlier failure exceeds R = 10_000 ms STILL FAIL.
  const tooLateForFirst = simulate([
    { at: 1_000, type: "fail", r: "0a1b2c3d", v: 16 },
    { at: 10_500, type: "fail", r: "0a1b2c3d", v: 16 },
    { at: 10_900, type: "http", r: "0a1b2c3d", v: 16, try: 2 },
    { at: 11_001, type: "outbox", r: "0a1b2c3d", v: 16, outcome: "marked" },
  ]);
  assert.equal(recoveredTransport(tooLateForFirst), null);
  assert.equal(stableWorkload(tooLateForFirst), false);

  // A marked outcome for a different version or different room never excuses an open failure on (r, v=16).
  const wrongKey = simulate([
    { at: 1_000, type: "fail", r: "0a1b2c3d", v: 16 },
    { at: 1_400, type: "http", r: "0a1b2c3d", v: 17, try: 1 },
    { at: 1_500, type: "outbox", r: "0a1b2c3d", v: 17, outcome: "marked" },
    { at: 1_600, type: "outbox", r: "deadbeef", v: 16, outcome: "marked" },
  ]);
  assert.equal(recoveredTransport(wrongKey), null);
  assert.equal(stableWorkload(wrongKey), false);
});

test("summary surfaces recoveredTransport count explicitly while keeping verdict strings compatible with aggregate (GH-101 N4)", () => {
  const { summarize } = require("./qualification.cjs");
  const { REQUIRED } = require("./aggregate.cjs");

  const withZero = {
    candidate: sha, mode: "gate-b-only", preflight: { status: "PASS" },
    gates: { A: "NOT RUN", B: "PASS", C: "NOT RUN", D: "PASS" },
    verdict: REQUIRED["gate-b-only"].verdict,
    workload: [{ gate: "B", exitCode: 0, recoveredTransport: { count: 0, maxRecoveryMs: 0, rule: "recovered-transport-v1" } }],
  };
  const zeroSummary = summarize(withZero);
  assert.match(zeroSummary, /Verdict: WARM-PATH GATE B ONLY PASSED; COLD-PATH NOT QUALIFIED/);
  assert.match(zeroSummary, /Recovered transport: 0 \(rule recovered-transport-v1\)/);
  assert.match(zeroSummary, /recovered provider timeouts 0 \(rule recovered-transport-v1\)/);

  const withRecovered = {
    candidate: sha, mode: "gate-a-only", preflight: { status: "PASS" },
    gates: { A: "PASS", B: "NOT RUN", C: "NOT RUN", D: "PASS" },
    verdict: REQUIRED["gate-a-only"].verdict,
    workload: [
      { gate: "A", browser: "chromium", exitCode: 0, recoveredTransport: { count: 1, maxRecoveryMs: 420, rule: "recovered-transport-v1" } },
      { gate: "A", browser: "firefox", exitCode: 0, recoveredTransport: { count: 0, maxRecoveryMs: 0, rule: "recovered-transport-v1" } },
      { gate: "A", browser: "webkit", exitCode: 0, recoveredTransport: { count: 2, maxRecoveryMs: 2500, rule: "recovered-transport-v1" } },
    ],
  };
  const recoveredSummary = summarize(withRecovered);
  assert.match(recoveredSummary, /Verdict: WARM-PATH GATE A ONLY PASSED; COLD-PATH NOT QUALIFIED/);
  assert.match(recoveredSummary, /Recovered transport: 3 \(max recovery 2500 ms, rule recovered-transport-v1\)/);
  assert.match(recoveredSummary, /Workload A\/chromium:.*recovered provider timeouts 1 \(max recovery 420 ms, rule recovered-transport-v1\)/);
  assert.match(recoveredSummary, /Workload A\/firefox:.*recovered provider timeouts 0 \(rule recovered-transport-v1\)/);
  assert.match(recoveredSummary, /Workload A\/webkit:.*recovered provider timeouts 2 \(max recovery 2500 ms, rule recovered-transport-v1\)/);
  // Verdict line itself stays identical to REQUIRED[mode].verdict so aggregate.cjs parser never breaks.
  assert.equal(withRecovered.verdict, REQUIRED["gate-a-only"].verdict);
});

test("a workload with unverified cleanup fails its Gate A stage, so cleanup failures stay blocking", () => {
  const zero = keys => Object.fromEntries(keys.split(" ").map(key => [key, 0]));
  const metrics = { leaseRelease: "released", cleanupVerified: true,
    counts: zero("capacity escapedReset checkedOutReset idleReset lockTimeout providerTransport providerStatus"),
    peaks: zero("pending poison retries oldest_pending_ms advisory_waiters idle_transactions other_role_sessions"),
    final: zero("rooms participants votes events pending poison retries oldest_pending_ms advisory_locks advisory_waiters idle_transactions other_role_sessions other_role_nonidle_sessions") };
  const ok = { exitCode: 0, terminalMilestone: true, metrics, transport: { http: { okCount: 1, nonOkCount: 0 }, failures: [], omittedFailures: 0 } };
  assert.equal(stableWorkload(ok), true);
  for (const broken of [
    { ...ok, metrics: { ...metrics, cleanupVerified: false } },
    { ...ok, metrics: { ...metrics, final: { ...metrics.final, rooms: 1 } } },
    { ...ok, metrics: { ...metrics, counts: { ...metrics.counts, providerTransport: 1 } } },
    { ...ok, transport: { http: { okCount: 0 }, failures: [], omittedFailures: 0 } },
    { ...ok, transport: { http: { okCount: 1, nonOkCount: 0 }, failures: [], omittedFailures: 1 } },
    { ...ok, remainingProcesses: true }, { ...ok, executionTimedOut: true }, { ...ok, interrupted: true },
  ]) assert.equal(stableWorkload(broken), false);
});

test("reproduction (run 45775582526, Chromium): eight events dispatched in the database but one marked outcome observed never passes", () => {
  const { observeProgressLine } = require("./workload-progress.cjs");
  const { transportProblems, workloadPasses } = require("./qualification.cjs");
  const zero = keys => Object.fromEntries(keys.split(" ").map(key => [key, 0]));
  const metrics = { leaseRelease: "released", cleanupVerified: true,
    counts: zero("capacity escapedReset checkedOutReset idleReset lockTimeout providerTransport providerStatus"),
    peaks: zero("pending poison retries oldest_pending_ms advisory_waiters idle_transactions other_role_sessions"),
    final: zero("rooms participants votes events pending poison retries oldest_pending_ms advisory_locks advisory_waiters idle_transactions other_role_sessions other_role_nonidle_sessions") };
  const transport = (n, marked = n, retry = 0) => ({ http: { count: n, okCount: n, nonOkCount: 0, maxMs: 409, over1000Ms: 0, over1400Ms: 0 },
    outcomes: { marked, retry_scheduled: retry, deferred: 0, permanent_rejection: 0 }, failures: [], omittedFailures: 0 });
  const sampled = (series, base) => {
    const state = { ...base };
    for (const [events, pending, retries = 0] of series) {
      observeProgressLine(state, "CINE026_DB_SAMPLE " + JSON.stringify({ votes: 3, events, pending, poison: 0, retries, rooms: 1, participants: 2,
        advisoryWaiters: 0, idleTransactions: 0, oldestPendingMs: 0, rttMs: 147 }), { startedMs: 0, nowMs: () => 1 });
    }
    return state;
  };
  const series = [[0, 0], [2, 2], [4, 1], [6, 0], [8, 1], [8, 0]];
  const base = { exitCode: 0, terminalMilestone: true, metrics };
  // Only the worker's single attempt was observed; the application server's seven were lost (T1).
  const lost = sampled(series, { ...base, transport: transport(1) });
  assert.equal(stableWorkload(lost), true, "the old decision passes vacuously");
  assert.deepEqual(transportProblems(lost), ["marked_below_dispatched", "http_ok_below_dispatched"]);
  // Gate C decides on the stable workload and the report alone, so the completeness check is the only difference.
  assert.equal(workloadPasses("C", lost, { valid: true }), false);
  const complete = sampled(series, { ...base, transport: transport(8) });
  assert.deepEqual(transportProblems(complete), []);
  assert.equal(workloadPasses("C", complete, { valid: true }), true);
  // an ambiguous acknowledgement replays the head, so more marked outcomes than events are fine
  assert.deepEqual(transportProblems(sampled(series, { ...base, transport: transport(9) })), []);
  assert.deepEqual(transportProblems(sampled(series, { ...base, transport: transport(8, 7) })), ["marked_below_dispatched"]);
  assert.deepEqual(transportProblems({ ...base, transport: transport(8) }), ["db_samples_missing"], "no independent count is no pass");
  assert.deepEqual(transportProblems(sampled(series, base)), ["transport_missing"]);
  // Failure side: the database recorded a failed attempt (retry_count 1) that the diagnostics never showed.
  const retriedSeries = [[0, 0], [2, 2], [2, 1, 1], [2, 0, 1]];
  assert.deepEqual(transportProblems(sampled(retriedSeries, { ...base, transport: transport(2) })), ["failures_below_db_retries"]);
  assert.deepEqual(transportProblems(sampled(retriedSeries, { ...base, transport: transport(2, 2, 1) })), []);
});

// The refusal of full mode must happen in the job that has no staging access, before the staging job can start.
test("the consent step that refuses full mode runs in the verify job and the staging job depends on it", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const workflow = fs.readFileSync(path.join(__dirname, "../../.github/workflows/cine026-hosted-qualification.yml"), "utf8");
  const verify = workflow.slice(workflow.indexOf("\n  verify:"), workflow.indexOf("\n  qualify:"));
  const qualify = workflow.slice(workflow.indexOf("\n  qualify:"));
  assert.match(verify, /run: node scripts\/cine026-actions\/qualification\.cjs authorize/);
  assert.match(verify, /DISPATCH_MODE: \$\{\{ inputs\.mode \}\}/);
  assert.doesNotMatch(verify, /SUPABASE_|environment:/, "the verify job has no staging credentials or environment");
  assert.match(qualify, /needs: verify/);
  assert.match(qualify, /environment: cine026-staging/);
  const workflowPin = /CANDIDATE:\s*([0-9a-f]{40})/.exec(workflow)?.[1];
  assert.equal(workflowPin, CANDIDATE_SHA, "workflow CANDIDATE pin must match qualification.cjs sha");
});
