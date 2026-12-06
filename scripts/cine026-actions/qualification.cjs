/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { readProbe, runColdStartProbe } = require("./cold-start-probe.cjs");
const { readWarmup, warmRealtimeTenant } = require("./realtime-warmup.cjs");

const { planWorkload, superviseWorkload, CLEANUP_MS, FORCE_GRACE_MS, JOB_MS, JOB_RESERVE_MS } = require("./workload-supervision.cjs");
const { requiredExecutionMs } = require("./execution-budget.cjs");
const { observeProgressLine } = require("./workload-progress.cjs");
const { aggregate, summarizeAggregate, parseRunIds } = require("./aggregate.cjs");

const candidate = path.resolve("candidate");
const temp = process.env.RUNNER_TEMP;
const project = "dmrbticnsczhyaiftrar";
// Pinned post-CINE-027 (PR #106 SQL batching) & post-GH-63 Phase A (PR #116 CINE063_OUTBOX_METRICS) main commit.
const sha = "ac3c72101118ec07c8314dff52010c65dc1de0e4";
// Gate C runs one browser per dispatch: 13 cases at their declared limits (about 52 minutes) fit one job, while the
// 39 cases of all three browsers (about 146 minutes) do not. Complete A-D acceptance is the `aggregate` of five runs
// (see aggregate.cjs): gate-a-only, gate-b-only and the three gate-c modes, all on the same workflow SHA.
const GATE_C_MODES = Object.freeze({ "gate-c-chromium": "chromium", "gate-c-firefox": "firefox", "gate-c-webkit": "webkit" });
const dispatchModes = ["preflight", "cold-start-probe", "gate-a-only", "gate-b-only", ...Object.keys(GATE_C_MODES), "full", "aggregate"];
// `full` (all gates in one job) is not admitted: its declared case limits do not fit one 120 minute job. The
// per-browser modes and `aggregate` replace it.
const FULL_MODE_ADMITTED = false;
// The pinned candidate stops the forked Next server when its CLI IPC channel disconnects.
// The Linux probe uses the candidate's helpers and enforces EOF and port closure when Gate B is admitted.
// Admission allows a scoped attempt under the existing dispatch guard. Hosted acceptance still requires evidence.
const GATE_B_ADMITTED = true;
const browsers = ["chromium", "firefox", "webkit"];
const fields = ["rooms", "participants", "votes", "events", "pending", "poison",
  "retries", "oldest_pending_ms", "advisory_locks", "advisory_waiters",
  "idle_transactions", "other_role_sessions", "other_role_nonidle_sessions"];
const countFields = ["capacity", "escapedReset", "checkedOutReset", "idleReset",
  "lockTimeout", "providerTransport", "providerStatus"];
const peakFields = ["pending", "poison", "retries", "oldest_pending_ms", "advisory_waiters",
  "idle_transactions", "other_role_sessions"];
const supervisorCodes = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENETDOWN", "ENETUNREACH", "EHOSTUNREACH",
  "ENOTFOUND", "EAI_AGAIN", "08000", "08001", "08003", "08006", "57P01", "57P02", "57P03",
  "53300", "57014", "55P03", "PG_READ_TIMEOUT", "RUNNER_SETUP_FAILED", "SUPERVISOR_CONNECTION_FAILED",
  "LEASE_BUSY", "BUILD_FAILED", "WORKER_NOT_READY", "MONITOR_FAILED", "WORKER_EXITED", "WORKLOAD_FAILED",
  "SUPERVISOR_OPERATION_FAILED", "CHILD_STOP_FAILED", "PORTS_UNCONFIRMED", "SHUTDOWN_STATE_UNCONFIRMED",
  "LEASE_RELEASE_UNCONFIRMED", "SUPERVISOR_CLOSE_UNCONFIRMED", "AUDIT_CONNECTION_FAILED",
  "CLEANUP_UNCONFIRMED", "AUDIT_CLOSE_UNCONFIRMED", "MOCK_CLEANUP_FAILED",
]);
const supervisorPhases = new Set([
  "runner_setup", "connect", "lease_acquire", "preflight", "build", "worker_start", "monitor", "workload",
  "phase_stop", "worker_stop", "port_check", "shutdown_read", "lease_release", "supervisor_close",
  "cleanup_audit", "audit_close", "mock_cleanup",
]);
const rootCredentials = [
  "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "SUPABASE_JWT_SECRET",
  "SUPABASE_PG_HOST", "SUPABASE_PG_USER", "SUPABASE_PG_PASSWORD",
];

function requireCondition(condition, code) {
  if (!condition) throw new Error(code);
}

function authorize(env) {
  requireCondition(env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
    env.GITHUB_REPOSITORY === "KaisAbiyyi/cinemania" && env.GITHUB_REF === "refs/heads/main" &&
    env.GITHUB_RUN_ATTEMPT === "1", "DISPATCH_CONTEXT_REFUSED");
  // `aggregate` reads the artifacts of earlier runs and never touches staging, so it needs no exclusive window.
  requireCondition(env.DISPATCH_SHA === sha && env.DISPATCH_PROJECT === project &&
    (env.DISPATCH_EXCLUSIVE === "true" || env.DISPATCH_MODE === "aggregate") && dispatchModes.includes(env.DISPATCH_MODE),
  "DISPATCH_CONSENT_REFUSED");
  // Fail-closed admission: refused before any staging step runs (this check is part of the consent step).
  requireCondition(FULL_MODE_ADMITTED || env.DISPATCH_MODE !== "full", "FULL_MODE_NOT_ADMITTED");
  requireCondition(GATE_B_ADMITTED || env.DISPATCH_MODE !== "gate-b-only", "GATE_B_NOT_ADMITTED");
}

function verifyCheckout() {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: candidate, encoding: "utf8" }).trim();
  requireCondition(head === sha, "CHECKOUT_SHA_MISMATCH");
}

async function verifyLivePR(token, request = fetch) {
  requireCondition(token, "PR_LOOKUP_TOKEN_MISSING");
  let response;
  try {
    response = await request("https://api.github.com/repos/KaisAbiyyi/cinemania/compare/" + sha + "...main", {
      headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json" },
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("PR_LOOKUP_TRANSPORT_FAILED");
  }
  requireCondition(response.ok, "PR_LOOKUP_HTTP_" + response.status);
  const comparison = await response.json();
  // The pinned post-CINE-027 candidate must reside on refs/heads/main (either identical to main or an ancestor of main).
  // Reject diverged, behind, or mismatched merge-base commits fail-closed.
  const onMain = comparison?.status === "identical" || comparison?.status === "ahead";
  requireCondition(onMain && comparison?.base_commit?.sha === sha && comparison?.merge_base_commit?.sha === sha,
    "PR_CANDIDATE_MISMATCH");
}

function configureStaging(directory, env, synthetic = false) {
  const staged = { ...env };
  const values = Object.fromEntries(rootCredentials.map(key => [key, env[key]]));
  if (synthetic) {
    for (const key of rootCredentials) values[key] = "synthetic-list-only";
    values.SUPABASE_PG_HOST = "db." + project + ".supabase.co";
  }
  requireCondition(rootCredentials.every(key => typeof values[key] === "string" &&
    values[key].trim() === values[key] && values[key].length > 0 && !/[\r\n\0]/.test(values[key])),
  "STAGING_CONFIGURATION_MISSING");
  const config = { ...values, SUPABASE_URL: "https://" + project + ".supabase.co",
    SUPABASE_PG_PORT: "5432", SUPABASE_PG_DATABASE: "postgres" };
  const credentials = path.join(directory, "staging.env");
  fs.writeFileSync(credentials, Object.entries(config).map(([key, value]) => key + "=" + value).join("\n"),
    { flag: "wx", mode: 0o600 });
  for (const key of [...rootCredentials, "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED"]) {
    delete staged[key];
  }
  return { ...staged, CINE018_STAGING_PROJECT: project, CINE018_STAGING_ENV_FILE: credentials };
}

function numericFields(value, keys) {
  if (!value || !keys.every(key => Number.isFinite(value[key]) && value[key] >= 0)) return null;
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

function readFailure(value) {
  if (!supervisorPhases.has(value?.phase) || !supervisorCodes.has(value?.code) ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.at)) return null;
  return { phase: value.phase, code: value.code, at: value.at };
}

function readMetrics(value) {
  if (!["released", "verified_absent", "unconfirmed", "not_acquired"].includes(value?.leaseRelease) ||
    typeof value.cleanupVerified !== "boolean" || (value.firstFailure && !readFailure(value.firstFailure))) return null;
  return {
    firstFailure: readFailure(value.firstFailure), leaseRelease: value.leaseRelease,
    cleanupVerified: value.cleanupVerified, final: numericFields(value.final, fields),
    counts: numericFields(value.counts, countFields), peaks: numericFields(value.peaks, peakFields),
  };
}

// Optional step 8 diagnostics from the candidate's Gate B script. They never decide a verdict, so anything that is not
// exactly an enumerated status and non-negative integers is dropped rather than becoming a missing-evidence failure.
const httpStatus = value => Number.isSafeInteger(value) && value >= 100 && value <= 599;
function readStep8Warmup(value) {
  if (!httpStatus(value?.routeStatus) || !httpStatus(value?.readStatus) || !count(value.routeMs) || !count(value.readMs)) return null;
  return { routeStatus: value.routeStatus, routeMs: value.routeMs, readStatus: value.readStatus, readMs: value.readMs };
}

function readStep8First(value) {
  const status = value?.status === null ? null : value?.status;
  const ms = value?.ms === null ? null : value?.ms;
  if ((status !== null && !httpStatus(status)) || (ms !== null && !count(ms)) || value?.hintReceived !== false) return null;
  return { status, ms, hintReceived: false };
}

function intFields(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !keys.every(key => count(value[key]))) return null;
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

// Sanitized GH-63 separated outbox metrics from Gate B (`CINE063_OUTBOX_METRICS`). Rebuilt strictly from allowlisted
// enumerations, booleans, bounded non-negative integers and monotonic finite quantiles; any extra or malformed field is
// dropped fail-closed without ever breaking a run or leaking raw strings.
function readOutboxMetrics(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!count(value.lock_failures) || !count(value.db_samples)) return null;
  const provider_failures = intFields(value.provider_failures, ["total", "transport", "status", "authorization", "rejected"]);
  if (!provider_failures || provider_failures.total !==
    provider_failures.transport + provider_failures.status + provider_failures.authorization + provider_failures.rejected) return null;
  const oldest_pending_ms = intFields(value.oldest_pending_ms, ["peak", "final"]);
  const continuous_pending_ms = intFields(value.continuous_pending_ms, ["peak", "final"]);
  const retry_count = intFields(value.retry_count, ["peak", "final"]);
  const poison_count = intFields(value.poison_count, ["peak", "final"]);
  if (!oldest_pending_ms || oldest_pending_ms.peak < oldest_pending_ms.final ||
    !continuous_pending_ms || continuous_pending_ms.peak < continuous_pending_ms.final ||
    !retry_count || retry_count.peak < retry_count.final ||
    !poison_count || poison_count.peak < poison_count.final) return null;
  let private_ws_delivery_latency_ms = null;
  if (value.private_ws_delivery_latency_ms !== null) {
    const lat = value.private_ws_delivery_latency_ms;
    const quantiles = ["min", "p50", "p95", "p99", "max"];
    if (!lat || typeof lat !== "object" || Array.isArray(lat) ||
      lat.transport !== "private_websocket" || typeof lat.uiPollFallbackUsed !== "boolean" ||
      !count(lat.appHttpReadsDuringWindow) || !count(lat.samples) || lat.samples < 1 ||
      !quantiles.every(key => typeof lat[key] === "number" && Number.isFinite(lat[key]) && lat[key] >= 0) ||
      !(lat.min <= lat.p50 && lat.p50 <= lat.p95 && lat.p95 <= lat.p99 && lat.p99 <= lat.max)) return null;
    private_ws_delivery_latency_ms = {
      transport: "private_websocket",
      uiPollFallbackUsed: lat.uiPollFallbackUsed,
      appHttpReadsDuringWindow: lat.appHttpReadsDuringWindow,
      samples: lat.samples,
      min: lat.min,
      p50: lat.p50,
      p95: lat.p95,
      p99: lat.p99,
      max: lat.max,
    };
  }
  return {
    lock_failures: value.lock_failures,
    provider_failures,
    oldest_pending_ms,
    continuous_pending_ms,
    retry_count,
    poison_count,
    db_samples: value.db_samples,
    private_ws_delivery_latency_ms,
  };
}

function readWorker(value) {
  const timings = key => Array.isArray(value[key]) && value[key].length === 2 &&
    value[key].every(ms => Number.isFinite(ms) && ms >= 0);
  if (value?.appCommit !== sha || JSON.stringify(value.versions) !== "[6,7]" ||
    !timings("receiptToPrivateHintMs") || !timings("receiptToDurableReadbackMs")) return null;
  return { appCommit: sha, versions: [6, 7], receiptToPrivateHintMs: value.receiptToPrivateHintMs,
    receiptToDurableReadbackMs: value.receiptToDurableReadbackMs };
}

const transportCategories = new Set([
  "client_deadline", "client_abort", "dns_failure", "connect_timeout", "connect_unreachable",
  "connection_reset", "connection_closed", "response_timeout", "tls_failure", "unexpected_redirect",
  "unknown_fetch_failure",
]);
const transportPhases = new Set([
  "connecting_or_queued", "request_head_written", "request_written_awaiting_response", "unobserved",
]);
const transportOutcomes = new Set(["marked", "retry_scheduled", "deferred", "permanent_rejection"]);
const count = value => Number.isSafeInteger(value) && value >= 0;
const connectionReuse = ["new", "reused", "unobserved"];

// Sanitized publisher/outbox attempt diagnostics. Every emitted value is rebuilt from fixed enumerations,
// bounded counters and ISO timestamps; nothing is copied from the child's output verbatim.
// Optional connection-reuse diagnostics from candidates that emit them. They never affect a gate verdict, so a
// malformed or absent value is dropped rather than turning a diagnostic add-on into missing transport evidence.
function readConnections(value) {
  const buckets = {};
  for (const kind of connectionReuse) {
    const bucket = numericFields(value?.[kind], ["count", "maxMs", "over500Ms", "maxSinceLastUseMs"]);
    if (!bucket) return undefined;
    buckets[kind] = bucket;
  }
  return buckets;
}

function readFailureConnection(value) {
  if (!connectionReuse.includes(value?.reuse)) return undefined;
  const optional = field => (count(value[field]) ? value[field] : null);
  return { reuse: value.reuse, ageMs: optional("ageMs"), sinceLastUseMs: optional("sinceLastUseMs") };
}

function readFailureTry(value) {
  return value === 1 || value === 2 ? value : undefined;
}

function readTransport(value) {
  const http = numericFields(value?.http, ["count", "okCount", "nonOkCount", "maxMs", "over1000Ms", "over1400Ms"]);
  const outcomes = numericFields(value?.outcomes, [...transportOutcomes]);
  if (!http || http.count !== http.okCount + http.nonOkCount || !outcomes || !Array.isArray(value.failures) || value.failures.length > 10 || !count(value.omittedFailures)) return null;
  const failures = [];
  for (const failure of value.failures) {
    if (!transportCategories.has(failure?.category) || !transportPhases.has(failure.phase) || !count(failure.ms) ||
      !count(failure.version) || !Array.isArray(failure.outbox) || failure.outbox.length > 4) return null;
    const outbox = [];
    for (const step of failure.outbox) {
      if (!transportOutcomes.has(step?.outcome) || !count(step.attempt) || !count(step.count) ||
        !count(step.observedAfterFailureMs)) return null;
      outbox.push({ outcome: step.outcome, attempt: step.attempt, count: step.count,
        observedAfterFailureMs: step.observedAfterFailureMs });
    }
    failures.push({
      category: failure.category, code: typeof failure.code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(failure.code) ? failure.code : null,
      phase: failure.phase, ms: failure.ms, version: failure.version,
      startedAt: typeof failure.startedAt === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(failure.startedAt) ? failure.startedAt : null,
      httpResponseReceived: false, outbox,
      ...(readFailureConnection(failure.connection) ? { connection: readFailureConnection(failure.connection) } : {}),
      ...(readFailureTry(failure.try) ? { try: failure.try } : {}),
    });
  }
  const connections = readConnections(value.connections);
  return { http, outcomes, failures, omittedFailures: value.omittedFailures, ...(connections ? { connections } : {}),
    ...(count(value.secondTryOk) ? { secondTryOk: value.secondTryOk } : {}) };
}

function observeLine(state, line, context) {
  if (observeProgressLine(state, line, context)) return true;
  const match = /^(CINE026_HOSTED_FAILURE|CINE026_HOSTED_SHUTDOWN|CINE026_HOSTED_METRICS|CINE026_WORKER_RECOVERY|CINE026_TRANSPORT_DIAGNOSTICS|CINE026_TRANSPORT_PARTIAL|CINE026_STEP8_WARMUP|CINE026_STEP8_FIRST|CINE063_OUTBOX_METRICS) (.+)$/.exec(line);
  if (!match) return;
  let payload;
  try { payload = JSON.parse(match[2]); } catch { return; }
  if (match[1] === "CINE026_HOSTED_FAILURE") state.firstFailure ??= readFailure(payload) ?? undefined;
  if (match[1] === "CINE026_HOSTED_SHUTDOWN") {
    state.shutdownSnapshot = { counts: numericFields(payload?.counts, countFields),
      peaks: numericFields(payload?.peaks, peakFields), observed: numericFields(payload?.immediate, fields) };
  }
  if (match[1] === "CINE026_HOSTED_METRICS") state.metrics = readMetrics(payload);
  if (match[1] === "CINE026_WORKER_RECOVERY") state.worker = readWorker(payload);
  if (match[1] === "CINE026_STEP8_WARMUP") {
    const warmup = readStep8Warmup(payload);
    if (warmup) state.step8 = { ...state.step8, warmup };
  }
  if (match[1] === "CINE026_STEP8_FIRST") {
    const first = readStep8First(payload);
    if (first) state.step8 = { ...state.step8, first };
  }
  if (match[1] === "CINE063_OUTBOX_METRICS") {
    const outboxMetrics = readOutboxMetrics(payload);
    if (outboxMetrics) state.outboxMetrics = outboxMetrics;
  }
  if (match[1] === "CINE026_TRANSPORT_DIAGNOSTICS") state.transport = readTransport(payload) ?? undefined;
  if (match[1] === "CINE026_TRANSPORT_PARTIAL") {
    const snapshot = readTransport(payload);
    if (!snapshot) return false;
    state.partialTransport = snapshot;
  }
  return true;
}

function readBrowserReport(report, expected, listing = false) {
  const counts = Object.fromEntries(browsers.map(browser => [browser, { selected: 0, passed: 0 }]));
  const convergence = [];
  const cases = [];
  const seen = new Set();
  let valid = Array.isArray(report?.suites) && report.errors?.length === 0;
  function visit(suites) {
    for (const suite of suites) {
      for (const spec of suite.specs ?? []) {
        for (const test of spec.tests ?? []) {
          const count = counts[test.projectName];
          if (!Object.hasOwn(counts, test.projectName) || typeof spec.title !== "string") { valid = false; continue; }
          const target = expected[test.projectName] ?? [];
          const index = target.findIndex(title => title === spec.title);
          if (index < 0) { valid = false; continue; }
          const key = test.projectName + "/" + index;
          if (seen.has(key)) valid = false;
          seen.add(key);
          count.selected++;
          const result = test.results?.[0];
          if (!listing && test.expectedStatus !== "passed") valid = false;
          if (!listing && test.status === "expected" && test.results?.length === 1 && result?.status === "passed") {
            count.passed++;
          }
          cases.push({ browser: test.projectName, scenario: target[index], status: listing ? "listed" :
            ["passed", "failed", "skipped", "timedOut", "interrupted"].includes(result?.status) ? result.status : "missing" });
          const attachment = result?.attachments?.find(item => item.name === "convergence-evidence.json");
          if (typeof attachment?.body === "string") {
            try {
              const raw = JSON.parse(Buffer.from(attachment.body, "base64").toString("utf8"));
              if (Array.isArray(raw.clients) && Number.isSafeInteger(raw.expectedVersion)) {
                convergence.push({ browser: test.projectName, version: raw.expectedVersion,
                  clients: raw.clients.slice(0, 5).map(client => ({
                    hint: client.hintDelivered === true, snapshot: client.snapshotReadAtVersion === true,
                    hintAfterAnchorMs: finiteOrNull(client.hintAfterAnchorMs),
                    snapshotStartAfterAnchorMs: finiteOrNull(client.snapshotStartAfterAnchorMs),
                    renderedAfterAnchorMs: finiteOrNull(client.renderedAfterAnchorMs),
                    snapshotStartedAfterHint: snapshotOrdering(client.hintToSnapshotStartMs),
                  })) });
              }
            } catch { /* An invalid attachment cannot count as convergence evidence. */ }
          }
        }
      }
      visit(suite.suites ?? []);
    }
  }
  if (valid) visit(report.suites);
  for (const browser of browsers) {
    const total = expected[browser]?.length ?? 0;
    if (counts[browser].selected !== total || (!listing && counts[browser].passed !== total)) valid = false;
  }
  return { valid, counts, cases, convergence };
}
function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function snapshotOrdering(delta) {
  if (!Number.isFinite(delta) || delta === 0) return null;
  return delta > 0;
}

const titles = [
  "2 independent clients reach one unanimous match through the real UI",
  "5 independent clients submit concurrent LIKE votes; exactly one wins",
  "partial SKIP defeats a two-of-three majority and advances only after the final vote",
  "the sixth browser context is rejected after five independent members join",
  "refresh retains a recorded vote and does not submit it twice",
  "authenticated members cannot read or vote in another room",
  "host browser disconnect is visible, and reconnect preserves the active round",
  "WebSocket interruption reconnects and resyncs the Supabase Realtime room",
  "same-page Realtime socket interruption recovers without closing the page",
  "transport cut: the same page recovers its private Realtime socket after a real network interruption",
  "90-second disconnected-host grace expires without a wall-clock sleep",
  "natural 90-second host grace elapses in real wall-clock time (no DB backdating)",
  "all twenty cards exhaust only after both independent clients skip each card",
];
const fullMatrix = Object.fromEntries(browsers.map(browser => [browser, titles]));
const browserTargets = [
  ["chromium", [titles[2]]],
  ["firefox", [titles[6]]],
  ["webkit", [titles[8], titles[9], titles[12]]],
];

const PROGRESS_REPORTER = path.join(__dirname, "progress-reporter.cjs");

// The workflow's own reporter rides along with the JSON reporter for runs (not for listings). It prints only
// counters and durations; see progress-reporter.cjs.
function browserArgs(browser, targets, withProgress = false) {
  return [withProgress ? "--reporter=json," + PROGRESS_REPORTER : "--reporter=json", ...(browser ? ["--project", browser, "--grep", targets.map(title => RegExp.escape(title)).join("|")] : [])];
}

function parseReport(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

async function preflight(stagedEnv) {
  const load = require(path.join(candidate, "tests/hosted-supabase/environment.cjs"));
  const { Client } = require(path.join(candidate, "node_modules/pg"));
  const budget = Number(process.env.CINE026_SESSION_POOL_SIZE);
  requireCondition(Number.isSafeInteger(budget) && budget >= 10, "SESSION_POOL_BUDGET_UNCONFIRMED");
  process.env.CINE018_STAGING_PROJECT = stagedEnv.CINE018_STAGING_PROJECT;
  process.env.CINE018_STAGING_ENV_FILE = stagedEnv.CINE018_STAGING_ENV_FILE;
  const staging = load.loadHostedStaging();
  const db = new Client({ ...staging.pgConfig, statement_timeout: 10_000, query_timeout: 12_000 });
  let firstError;
  db.on("error", error => { firstError ??= error; });
  try {
    await db.connect();
    await db.query("BEGIN READ ONLY");
    await load.assertEmptyHostedApplication(db);
    const { rows: [state] } = await db.query(`SELECT
      (SELECT count(*)::int FROM public.room_participants) AS participants,
      (SELECT count(*)::int FROM public.votes) AS votes,
      (SELECT count(*)::int FROM public.room_events) AS events,
      (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory'
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS advisory,
      (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()
         AND backend_type = 'client backend' AND pid <> pg_backend_pid()
         AND (usename = current_user OR state LIKE 'idle in transaction%')) AS competing,
      current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
        - current_setting('reserved_connections')::int
        - (SELECT count(*)::int FROM pg_stat_activity WHERE backend_type = 'client backend') AS server_slots`);
    requireCondition(["participants", "votes", "events", "advisory", "competing"].every(k => state[k] === 0),
      "STAGING_ISOLATION_FAILED");
    requireCondition(state.server_slots >= 9, "SERVER_SESSION_BUDGET_INSUFFICIENT");
    await db.query("COMMIT");
    for (let i = 0; i < 3; i++) {
      await db.query("SELECT 1");
      const response = await fetch(staging.url + "/auth/v1/health", {
        redirect: "error", headers: { apikey: staging.stackEnv.ANON_KEY }, signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      requireCondition(response.ok, "STAGING_HTTPS_HEALTH_FAILED");
    }
  } catch (error) {
    firstError ??= error;
  } finally {
    try { await db.end(); } catch (error) { firstError ??= error; }
  }
  if (firstError) throw firstError;
  return { tls: "verify-full", probes: 3, sessionPoolLowerBound: budget, baselineEmpty: true };
}

const cancellation = new AbortController();

function runWorkload(args, env, budget, onCheckpoint, w3EndMs = null) {
  const child = spawn(process.execPath, [require.resolve("./workload-supervision.cjs"), ...args], {
    cwd: candidate, env, detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  function signalGroup(signal) {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      // A missing group is normal after exit. Other errors cannot prove it stopped.
      return signal === 0 && error.code !== "ESRCH";
    }
  }
  return superviseWorkload(child, {
    budget, signal: cancellation.signal, onCheckpoint,
    observe: (state, line, context) => observeLine(state, line, { ...context, w3EndMs }),
    groupAlive: () => signalGroup(0), killGroup: signalGroup,
  });
}

// When the third warm-up request finished, from the supervisor's own clock: its start plus its measured duration.
function warmupEndMs(warmup) {
  const third = warmup?.requests?.[2];
  const started = Date.parse(third?.startedAt);
  return Number.isFinite(started) && Number.isSafeInteger(third?.ms) ? started + third.ms : null;
}

function verifiedCleanup(result) {
  const m = result.metrics;
  return result.terminalMilestone === true && !result.cleanupTimedOut && !result.forcedTermination &&
    !result.interrupted && !result.remainingProcesses && !result.spawnFailed && !result.evidenceWriteFailed &&
    m?.leaseRelease === "released" && m.cleanupVerified &&
    m.final != null && fields.every(key => m.final[key] === 0);
}

function hasTransportEvidence(result) {
  return result.transport?.http?.okCount > 0;
}

// Nested processes the pinned Gate B starts on its success path: two app instances at the start plus the first
// instance after the committer kill (3), two workers at the start, two after the first restart and one after the
// second (5), and two authority-commit children that are killed (2). drift guard
// (nested-stream-tap.test.cjs) counts these call sites in the pinned source so a repin cannot silently change them.
const EXPECTED_NESTED = Object.freeze({ app: 3, worker: 5, fault: 2 });

// The Gate B failure site as one line of text: error class, optional code, and the frames as file:line, innermost
// first. Every value was validated against its allowlist when the progress ledger stored it.
function failureSiteText(site) {
  const frames = [1, 2, 3].filter(index => site["f" + index] !== null).map(index => site["f" + index] + ":" + site["l" + index]);
  const wait = site.want === null ? "" : "; waiting for WS version " + site.want + ", received " + site.seenCount +
    (site.seenMax === null ? "" : " (highest " + site.seenMax + ")");
  return site.name + (site.code ? " [" + site.code + "]" : "") + (frames.length ? " at " + frames.join(" <- ") : "") + wait;
}

// Why the nested evidence of a Gate B result is not complete, as enumerations. An empty list means every expected
// generation was reported with its output attached (the fault committers run with ignored stdio by design), ended
// with a terminal record, was not an unexpected crash, and every forwarded line was received. Intentional kills
// (restart, cleanup) are fine; absent, partial, duplicated, malformed or overflowing records are not. Nothing is
// inferred from spawn alone or from silence.
function nestedProblems(result) {
  const nested = result.progress?.nested;
  if (!nested || nested.tapReady !== true) return ["tap_not_loaded"];
  const problems = new Set();
  if (Object.values(nested.invalid).some(count => count > 0)) problems.add("invalid_events");
  for (const [kind, expected] of Object.entries(EXPECTED_NESTED)) {
    const streams = nested.streams.filter(stream => stream.kind === kind).sort((x, y) => x.n - y.n);
    if (streams.length !== expected || streams.some((stream, index) => stream.n !== index + 1)) problems.add(kind + "_generations");
    for (const stream of streams) {
      if (kind !== "fault" && stream.piped !== true) problems.add(kind + "_not_attached");
      if (stream.exit === null) problems.add(kind + "_no_terminal_record");
      else if (stream.exit === "failed") problems.add(kind + "_crashed");
      // A signal exit is a planned stop only if the parent asked for it first.
      else if (stream.exit === "killed" && stream.killRequested !== true) problems.add(kind + "_killed_unexpectedly");
      // An attached generation must reach the end of both output streams; only then is its tally final. The
      // reconciliation uses that final tally, so a line still in a pipe at exit cannot go missing unnoticed.
      let forwarded = stream.forwarded;
      if (stream.piped === true) {
        if (!stream.eof?.out || !stream.eof?.err) problems.add(kind + "_stream_not_drained");
        else forwarded = stream.eof.out.forwarded + stream.eof.err.forwarded;
      }
      // Per generation, so a surplus of one stream cannot cover for lines lost from another.
      if (stream.received < forwarded) problems.add("forwarded_lines_lost");
      if (stream.received > forwarded) problems.add("unaccounted_lines");
    }
  }
  return [...problems];
}

function nestedEvidence(result) {
  return nestedProblems(result).length === 0;
}

// Why the per-case progress of a Gate A result is not complete, as enumerations. It never replaces the Playwright
// report, the terminal metrics or the transport report: Gate A needs all of them.
function progressProblems(result, expectedCases) {
  const progress = result.progress;
  if (!progress || progress.reporter.total === null) return ["reporter_not_observed"];
  const problems = new Set();
  if (progress.reporter.rejected > 0) problems.add("invalid_events");
  if (progress.reporter.total !== expectedCases) problems.add("selection_mismatch");
  if (progress.runEnd === null) problems.add("run_end_missing");
  else if (progress.runEnd.status !== "passed") problems.add("run_not_passed");
  const indices = progress.cases.map(item => item.index).sort((x, y) => x - y);
  if (indices.length !== expectedCases || indices.some((value, position) => value !== position)) problems.add("case_mismatch");
  for (const item of progress.cases) {
    if (!item.startSeen || item.endedAfterMs === null) problems.add("case_incomplete");
    else if (item.status !== "passed") problems.add("case_not_passed");
  }
  return [...problems];
}

function progressEvidence(result, expectedCases) {
  return progressProblems(result, expectedCases).length === 0;
}

// Why the publish diagnostics of a workload cannot be shown to be complete, as enumerations. Every event the database
// shows as dispatched went through one successful publish followed by a `marked` outbox record, so the diagnostics
// must account for at least the database's own lower bound. If they do not, some publisher's output was not observed
// (for example the application server behind Playwright's webServer), and "no failures were seen" proves nothing
// about it. The failure side is checked the same way: every failure the outbox records durably raises retry_count by
// one and is followed, in the same transaction, by a `retry_scheduled` or `permanent_rejection` record, so a database
// that shows more recorded failures than the diagnostics did means a failure went unseen. (A `deferred` attempt makes
// no request and writes nothing, so it is not counted on either side.) Without database samples there is no
// independent count, so that is a problem too, never a pass.
function transportProblems(result) {
  const { dispatched, retried } = result.progress ?? {};
  if (!result.progress || result.progress.sampleCount === 0 || !Number.isSafeInteger(dispatched?.lowerBound) ||
    !Number.isSafeInteger(retried?.lowerBound)) return ["db_samples_missing"];
  if (!result.transport) return ["transport_missing"];
  const { outcomes, http } = result.transport;
  const problems = [];
  if (outcomes.marked < dispatched.lowerBound) problems.push("marked_below_dispatched");
  if (http.okCount < dispatched.lowerBound) problems.push("http_ok_below_dispatched");
  if (outcomes.retry_scheduled + outcomes.permanent_rejection < retried.lowerBound) problems.push("failures_below_db_retries");
  return problems;
}

// The decision for one workload. `report` is the Playwright report (Gates A and C), `expectedCases` the size of the
// source-bound selection given to the progress reporter (every Gate A workload, and a per-browser Gate C workload).
function workloadPasses(gate, result, report, expectedCases) {
  if (!stableWorkload(result) || transportProblems(result).length > 0) return false;
  if (gate === "B") return Boolean(result.worker) && nestedEvidence(result);
  const sourceBound = gate === "A" || Number.isSafeInteger(expectedCases);
  return report?.valid === true && (!sourceBound || progressEvidence(result, expectedCases));
}

// Transport rule "recovered-transport-v1" (owner-approved in chat 2026-12-04, #101). A publisher request that timed out
// or was reset is acceptable only when the same room and version was then marked dispatched within maxRecoveryMs of
// the failure, and at most maxFailures such attempts occur in one workload. This replaces "no failed attempt at all",
// which tested the provider's latency tail rather than whether delivery recovered. HTTP statuses outside 2xx, omitted
// failures, DB connection counters and every cleanup check stay at zero tolerance. It is not applied to evidence that
// was collected before it existed.
const RECOVERY = Object.freeze({ rule: "recovered-transport-v1", maxFailures: 3, maxRecoveryMs: 10_000 });

// The recovered failures of one workload ({ count, maxRecoveryMs, rule }), or null when the transport evidence does not
// satisfy the rule: a failure without a later "marked" outcome inside the bound, too many failures, an omitted failure,
// or a supervisor count that does not match the failures the aggregator observed.
function recoveredTransport(result) {
  const failures = result?.transport?.failures;
  if (!Array.isArray(failures) || result.transport.omittedFailures !== 0 || failures.length > RECOVERY.maxFailures ||
    result.metrics?.counts?.providerTransport !== failures.length) return null;
  let maxRecoveryMs = 0;
  for (const failure of failures) {
    // `readTransport` already rejects these shapes, but this function is exported and also takes in-memory input, so
    // it does not rely on that: anything that is not a well-formed outbox with non-negative integer timings is "not
    // recovered", never a pass and never a throw.
    if (!Array.isArray(failure?.outbox) || !failure.outbox.every(step => step !== null && typeof step === "object" && count(step.observedAfterFailureMs))) return null;
    const marked = failure.outbox.find(step => step.outcome === "marked");
    if (!marked || marked.observedAfterFailureMs > RECOVERY.maxRecoveryMs) return null;
    maxRecoveryMs = Math.max(maxRecoveryMs, marked.observedAfterFailureMs);
  }
  return { count: failures.length, maxRecoveryMs, rule: RECOVERY.rule };
}

function stableWorkload(result) {
  return result.exitCode === 0 && !result.executionTimedOut && !result.firstFailure && !result.metrics?.firstFailure &&
    verifiedCleanup(result) && hasTransportEvidence(result) && result.transport.http.nonOkCount === 0 &&
    recoveredTransport(result) !== null &&
    result.metrics.counts != null && result.metrics.peaks != null &&
    ["capacity", "escapedReset", "checkedOutReset", "idleReset", "providerStatus"]
      .every(key => result.metrics.counts[key] === 0);
}

const preflightCodes = new Set([
  "DISPATCH_CONTEXT_REFUSED", "DISPATCH_CONSENT_REFUSED", "CHECKOUT_SHA_MISMATCH",
  "PR_CANDIDATE_MISMATCH", "STAGING_CONFIGURATION_MISSING", "SESSION_POOL_BUDGET_UNCONFIRMED",
  "STAGING_ISOLATION_FAILED", "SERVER_SESSION_BUDGET_INSUFFICIENT", "STAGING_HTTPS_HEALTH_FAILED",
  "STAGING_PG_CONNECTION_FAILED", "CANDIDATE_SUPERVISOR_UNSUPPORTED", "LEASE_BUSY", "WARMUP_CONFIGURATION_INVALID", "WARMUP_NOT_READY",
  "WARMUP_CLEANUP_UNCONFIRMED", "WORKFLOW_BUDGET_EXHAUSTED", "WORKLOAD_INTERRUPTED", "FULL_MODE_NOT_ADMITTED",
  "GATE_B_NOT_ADMITTED", "AGGREGATE_RUNS_INVALID", "AGGREGATE_HOLD",
]);
function recoveredTransportSummary(workloads) {
  if (!Array.isArray(workloads)) return null;
  let seen = false;
  let total = 0;
  let maxRecoveryMs = 0;
  for (const w of workloads) {
    const rec = w?.recoveredTransport;
    if (rec && rec.rule === RECOVERY.rule && count(rec.count) && count(rec.maxRecoveryMs)) {
      seen = true;
      total += rec.count;
      maxRecoveryMs = Math.max(maxRecoveryMs, rec.maxRecoveryMs);
    }
  }
  return seen ? { count: total, maxRecoveryMs, rule: RECOVERY.rule } : null;
}

function formatRecoveredTransport(rec) {
  return rec.count > 0
    ? rec.count + " (max recovery " + rec.maxRecoveryMs + " ms, rule " + rec.rule + ")"
    : "0 (rule " + rec.rule + ")";
}

function summarize(evidence) {
  const totalRecovered = recoveredTransportSummary(evidence.workload);
  return ["## CINE-026/063 staging qualification", "",
    "Candidate: " + evidence.candidate, "Mode: " + evidence.mode,
    "Preflight: " + evidence.preflight.status,
    ...Object.entries(evidence.gates).map(([gate, status]) => "Gate " + gate + ": " + status),
    "Verdict: " + evidence.verdict,
    ...(totalRecovered ? ["Recovered transport: " + formatRecoveredTransport(totalRecovered)] : []),
    ...evidence.workload.map(w => "Workload " + w.gate + (w.browser ? "/" + w.browser : "") + ": exit " + w.exitCode +
      (w.executionTimedOut ? "; execution timeout" + (w.budgetBinding ? " (budget clipped by the job ceiling)" : "") : "") +
      (w.teardownStalled ? "; Playwright teardown stalled after run end" : "") +
      (w.progressAtStop ? "; progress at stop " + w.progressAtStop : "") +
      (w.progress?.firstPublish ? "; first publish attempt observed " + (w.progress.firstPublish.observedAfterW3Ms ?? "n/a") +
        " ms after W3 (via " + w.progress.firstPublish.via + ", attempt " + w.progress.firstPublish.attemptMs + " ms)" : "") +
      (w.progress ? "; cases ended " + w.progress.cases.filter(item => item.endedAfterMs !== null).length + "/" + w.progress.cases.length +
        "; peak pending " + w.progress.peaks.continuousPendingMs + " ms continuous, db round trip " + w.progress.peaks.rttMs + " ms" +
        "; dispatched in db >= " + w.progress.dispatched.lowerBound + ", marked " + (w.transport?.outcomes?.marked ?? "n/a") +
        ", http 2xx " + (w.transport?.http?.okCount ?? "n/a") + "; failures recorded in db >= " + w.progress.retried.lowerBound +
        ", observed " + (w.transport ? w.transport.outcomes.retry_scheduled + w.transport.outcomes.permanent_rejection : "n/a") : "") +
      (w.recoveredTransport && w.recoveredTransport.rule === RECOVERY.rule && count(w.recoveredTransport.count) && count(w.recoveredTransport.maxRecoveryMs)
        ? "; recovered provider timeouts " + formatRecoveredTransport(w.recoveredTransport) : "") +
      (w.outboxMetrics
        ? "; outbox metrics (CINE063_OUTBOX_METRICS): lock_failures=" + w.outboxMetrics.lock_failures +
          ", provider_failures=" + w.outboxMetrics.provider_failures.total +
          " (transport=" + w.outboxMetrics.provider_failures.transport +
          ", status=" + w.outboxMetrics.provider_failures.status +
          ", auth=" + w.outboxMetrics.provider_failures.authorization +
          ", rejected=" + w.outboxMetrics.provider_failures.rejected + ")" +
          ", oldest_pending_ms peak=" + w.outboxMetrics.oldest_pending_ms.peak +
          " (final=" + w.outboxMetrics.oldest_pending_ms.final + ")" +
          ", continuous_pending_ms peak=" + w.outboxMetrics.continuous_pending_ms.peak +
          " (final=" + w.outboxMetrics.continuous_pending_ms.final + ")" +
          ", retry_count peak=" + w.outboxMetrics.retry_count.peak +
          ", poison_count peak=" + w.outboxMetrics.poison_count.peak +
          (w.outboxMetrics.private_ws_delivery_latency_ms
            ? ", private_ws_delivery_latency_ms p50=" + w.outboxMetrics.private_ws_delivery_latency_ms.p50 +
              " p95=" + w.outboxMetrics.private_ws_delivery_latency_ms.p95 +
              " p99=" + w.outboxMetrics.private_ws_delivery_latency_ms.p99 +
              " max=" + w.outboxMetrics.private_ws_delivery_latency_ms.max +
              " ms (samples=" + w.outboxMetrics.private_ws_delivery_latency_ms.samples +
              ", uiPollFallbackUsed=" + w.outboxMetrics.private_ws_delivery_latency_ms.uiPollFallbackUsed + ")"
            : ", private_ws_delivery_latency_ms=null") : "") +
      (w.progress?.nested?.failureSite ? "; failure site " + failureSiteText(w.progress.nested.failureSite) : "") +
      (w.transportProblems?.length ? "; transport evidence incomplete: " + w.transportProblems.join(", ") : "") + "."),
    ...(evidence.warmup ? ["Realtime warm-up (qualification-only): " + evidence.warmup.status + "; " +
      evidence.warmup.requests.map(r => r.id + " " + (r.http ?? r.failure) + " " + r.ms + " ms").join(", ") + "."] : []),
    ...(evidence.coverage ? ["Warm-path acceptance: " + evidence.coverage.warmPathAcceptance +
      ". Cold-path recovery: " + evidence.coverage.coldPathRecovery + " (not measured in this run)."] : []),
    ...(evidence.mode === "cold-start-probe" && evidence.probe ? ["Probe: " + evidence.probe.verdict + "; cold first " + evidence.probe.coldFirstMs +
      " ms, warm median " + evidence.probe.warmMedianMs + " ms, warm max " + evidence.probe.warmMaxMs + " ms, concurrent max " +
      evidence.probe.concurrentMaxMs + " ms" +
      (evidence.probe.partitionMissingCount ? ", partition missing 422: " + evidence.probe.partitionMissingCount : "") +
      ". Diagnostic only: not Gate A-D acceptance."] : []),
    ...(SCOPES[evidence.mode] ? ["Scope: " + SCOPES[evidence.mode] + " only. The other gates were intentionally not run; this is " +
      "not A-D acceptance on its own (see the aggregate mode)."] : []),
    "", "Evidence contains allowlisted counts and timings only, plus, for a failed Gate B script, an error class and " +
      "repository file:line frames.", ""].join("\n");
}

// One-gate dispatch modes: the gate each one runs, its scope label and its own success verdict. A scoped pass is
// never complete A-D acceptance; only `aggregate` can combine five of them into that.
const SCOPES = Object.freeze({
  "gate-a-only": "Gate A", "gate-b-only": "Gate B",
  ...Object.fromEntries(Object.entries(GATE_C_MODES).map(([mode, browser]) => [mode, "Gate C " + browser.toUpperCase()])),
});
const SCOPED_GATE = Object.freeze({ "gate-a-only": "A", "gate-b-only": "B", ...Object.fromEntries(Object.keys(GATE_C_MODES).map(mode => [mode, "C"])) });
function scopedVerdict(mode) {
  return "WARM-PATH " + SCOPES[mode].toUpperCase() + " ONLY PASSED; COLD-PATH NOT QUALIFIED";
}
const workloadModes = [...Object.keys(SCOPES), "full"];
const LEASE_KEY = "cinematch:hosted-qualification";
const POOLER_QUIET_WINDOW_MS = 135_000;

// One exclusive-lease probe session. The probe itself never touches PostgreSQL; the lease only fences other
// staging users. Cleanup is fail-closed: lease release must be acknowledged and an independent fresh
// session must read back the clean baseline, otherwise Gate D is UNCONFIRMED and the verdict is HOLD.
const probeDependencies = () => ({
  load: require(path.join(candidate, "tests/hosted-supabase/environment.cjs")),
  Client: require(path.join(candidate, "node_modules/pg")).Client,
  readback: preflight, probe: runColdStartProbe, warm: warmRealtimeTenant,
  secret: process.env.SUPABASE_SECRET_KEY, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
});

// Runs `action` while this process holds the exclusive staging lease on a dedicated session. `cleanup` is
// updated in place. The lease release must be acknowledged, then an independent fresh session reads back
// the clean baseline (retained pooler sessions may need one bounded quiet window). Returns the first
// error instead of throwing so the caller can record evidence before failing.
async function leasedSession(env, deps, action, cleanup, applicationName) {
  const { load, Client } = deps;
  const staging = load.loadHostedStaging();
  const db = new Client({ ...staging.pgConfig, statement_timeout: 10_000, query_timeout: 12_000, application_name: applicationName });
  let firstError;
  let released = false;
  db.on("error", error => { firstError ??= error; });
  try {
    await db.connect();
    const lock = await db.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired", [LEASE_KEY]);
    requireCondition(lock.rows[0].acquired === true, "LEASE_BUSY");
    cleanup.leaseRelease = "unconfirmed";
    await action(staging);
  } catch (error) {
    firstError ??= error;
  } finally {
    if (cleanup.leaseRelease === "unconfirmed") {
      try {
        const unlock = await db.query("SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS released", [LEASE_KEY]);
        released = unlock.rows[0].released === true;
      } catch (error) { firstError ??= error; }
      cleanup.leaseRelease = released ? "released" : "unconfirmed";
    }
    try { await db.end(); } catch (error) { firstError ??= error; }
  }
  for (let attempt = 0; attempt < 2 && cleanup.readback !== "PASS"; attempt++) {
    if (attempt === 1) await deps.sleep(POOLER_QUIET_WINDOW_MS);
    try {
      await deps.readback(env);
      cleanup.readback = "PASS";
    } catch { cleanup.readback = "FAIL"; }
  }
  return firstError;
}

// One exclusive-lease probe session. The probe itself never touches PostgreSQL; the lease only fences other
// staging users. Cleanup is fail-closed: lease release must be acknowledged and an independent fresh
// session must read back the clean baseline, otherwise Gate D is UNCONFIRMED and the verdict is HOLD.
async function runProbeSession(env, evidence, deps = probeDependencies()) {
  evidence.cleanup = { leaseRelease: "not_acquired", readback: "NOT RUN" };
  const firstError = await leasedSession(env, deps, async staging => {
    const probe = readProbe(await deps.probe({ url: staging.url, secret: deps.secret }));
    requireCondition(probe, "QUALIFICATION_SETUP_FAILED");
    evidence.probe = probe;
  }, evidence.cleanup, "cine026-probe-supervisor");
  evidence.gates.D = evidence.cleanup.leaseRelease === "released" && evidence.cleanup.readback === "PASS" ? "PASS" : "UNCONFIRMED";
  if (firstError) throw firstError;
}

// Qualification-only Realtime tenant warm-up before the hosted gates. It holds the exclusive lease while it
// runs, releases it with confirmation and reads the clean baseline back from a fresh session BEFORE the
// workload starts (the workload takes its own lease). A warm-up that is not READY, or whose cleanup is not
// confirmed, stops the run before any gate: failing closed is never a silent pass.
async function runWarmupSession(env, evidence, deps = probeDependencies()) {
  const cleanup = { leaseRelease: "not_acquired", readback: "NOT RUN" };
  let warmup;
  const firstError = await leasedSession(env, deps, async staging => {
    warmup = readWarmup(await deps.warm({ url: staging.url, secret: deps.secret }));
    requireCondition(warmup, "QUALIFICATION_SETUP_FAILED");
  }, cleanup, "cine026-warmup-supervisor");
  evidence.warmup = warmup ? { ...warmup, completedAt: new Date().toISOString(), cleanup } : { status: "NOT_RUN", requests: [], cleanup };
  const cleaned = cleanup.leaseRelease === "released" && cleanup.readback === "PASS";
  if (!cleaned) evidence.gates.D = "UNCONFIRMED";
  if (firstError) throw firstError;
  requireCondition(cleaned, "WARMUP_CLEANUP_UNCONFIRMED");
  requireCondition(warmup.status === "READY", "WARMUP_NOT_READY");
}

// Warm-path acceptance is the only thing the hosted gates can establish after a warm-up. Cold-path recovery
// (bounded outbox recovery and first-event delivery after tenant idle) is a separate criterion that is
// designed in docs/cine026-hosted-qualification.md and is NOT measured here, so it is never reported as passed.
function coverageOf(evidence) {
  if (!workloadModes.includes(evidence.mode)) return undefined;
  const passed = evidence.verdict !== "HOLD";
  return { warmPathAcceptance: !passed ? "HOLD" : evidence.mode === "full" ? "PASS (GATES A-D)" : "PASS (" + SCOPES[evidence.mode].toUpperCase() + " ONLY)",
    coldPathRecovery: "NOT QUALIFIED" };
}

// Gate order. `gate-a-only` runs the five targeted browser scenarios and never dispatches Gate B or C,
// even when Gate A passes completely. Execution stops at the first failing Gate A workload. `gate-b-only` runs only
// the worker proof; a gate-c mode runs only the 13 cases of its browser, with that list as the source-bound selection.
async function runGateSequence(mode, run, evidence) {
  if (mode === "gate-b-only") {
    evidence.gates.B = await run("B") ? "PASS" : "FAIL";
    return;
  }
  if (GATE_C_MODES[mode]) {
    evidence.gates.C = await run("C", GATE_C_MODES[mode], titles) ? "PASS" : "FAIL";
    return;
  }
  for (const [browser, targets] of browserTargets) {
    evidence.gates.A = await run("A", browser, targets) ? "PASS" : "FAIL";
    if (evidence.gates.A === "FAIL") break;
  }
  if (mode !== "full") return;
  if (evidence.gates.A === "PASS") evidence.gates.B = await run("B") ? "PASS" : "FAIL";
  if (evidence.gates.B === "PASS") evidence.gates.C = await run("C") ? "PASS" : "FAIL";
}

// Hosted gates never start on a tenant whose warm-up is not READY with confirmed cleanup.
async function runWarmedGates(env, evidence, run, deps) {
  await runWarmupSession(env, evidence, deps);
  await runGateSequence(evidence.mode, run, evidence);
}

// A scoped Gate A pass is never reported as complete A-D acceptance.
function decideVerdict(evidence, wasInterrupted) {
  if (evidence.failure || wasInterrupted || evidence.preflight.status !== "PASS") return "HOLD";
  if (evidence.mode === "preflight") return "READ-ONLY PREFLIGHT PASSED";
  if (evidence.mode === "cold-start-probe") {
    // A diagnostic, not acceptance: Gates A-C must stay NOT RUN and cleanup must be verified.
    if (evidence.gates.D !== "PASS" || !evidence.probe ||
      [evidence.gates.A, evidence.gates.B, evidence.gates.C].some(gate => gate !== "NOT RUN")) return "HOLD";
    return { COLD_START_REPRODUCED: "COLD-START PROBE REPRODUCED",
      COLD_START_PARTITION_MISSING: "COLD-START PROBE: MISSING MESSAGES PARTITION",
      PER_ROOM_EFFECT_OBSERVED: "COLD-START PROBE COMPLETE: PER-ROOM EFFECT",
      WARM_PATH_NOT_CLEAN: "COLD-START PROBE COMPLETE: WARM PATH NOT CLEAN" }[evidence.probe.verdict] ?? "COLD-START PROBE INCONCLUSIVE";
  }
  // Hosted gates run on a warmed tenant, so a pass is warm-path evidence only and says nothing about cold-path recovery.
  const warmed = evidence.warmup?.status === "READY" && evidence.warmup.cleanup?.leaseRelease === "released" &&
    evidence.warmup.cleanup?.readback === "PASS";
  if (!warmed) return "HOLD";
  const scoped = SCOPED_GATE[evidence.mode];
  if (scoped) {
    // Exactly the scoped gate passed, Gate D passed, and every other gate stayed NOT RUN.
    const others = ["A", "B", "C"].filter(gate => gate !== scoped);
    return evidence.gates[scoped] === "PASS" && evidence.gates.D === "PASS" &&
      others.every(gate => evidence.gates[gate] === "NOT RUN") ? scopedVerdict(evidence.mode) : "HOLD";
  }
  return Object.values(evidence.gates).every(gate => gate === "PASS") ?
    "WARM-PATH ACCEPTANCE: ALL GATES PASSED; COLD-PATH RECOVERY NOT QUALIFIED" : "HOLD";
}

const PREFLIGHT_HEADROOM_MS = 150_000;
const WARMUP_HEADROOM_MS = 8 * 60_000;

function checkWorkloadBudget(gate, startedAt, reservedMs = 0, requiredMs = null) {
  const budget = planWorkload(gate, startedAt, Date.now(), reservedMs, requiredMs);
  requireCondition(budget, "WORKFLOW_BUDGET_EXHAUSTED");
  return budget;
}

// Gate A runs its browser workloads one after another, each with its own cleanup. The declared limits of all
// of them, with cleanup and forced-stop grace, must fit in what is left of the job before staging is touched;
// otherwise the run stops with HOLD instead of being cut off halfway.
function gateAPlan() {
  return browserTargets.map(([browser, targets]) => ({ gate: "A", browser, targets, requiredMs: requiredExecutionMs(targets) }));
}
// The workloads one dispatch mode runs, in order, each with the budget derived from its declared limits (Gate B keeps
// its nominal minutes; `requiredMs: null` lets planWorkload use them). A gate-c mode is one browser's 13 cases.
function modePlan(mode) {
  if (mode === "gate-b-only") return [{ gate: "B", browser: null, targets: null, requiredMs: null }];
  if (GATE_C_MODES[mode]) return [{ gate: "C", browser: GATE_C_MODES[mode], targets: titles, requiredMs: requiredExecutionMs(titles) }];
  return gateAPlan();
}
function checkEnvelope(plan, startedAt, reservedMs = 0, now = Date.now()) {
  const remaining = startedAt + JOB_MS - now - JOB_RESERVE_MS - reservedMs;
  const needed = plan.reduce((sum, item) => sum + (item.requiredMs ?? planWorkload(item.gate, now, now).executionMs) +
    CLEANUP_MS + FORCE_GRACE_MS, 0);
  requireCondition(Number.isSafeInteger(startedAt) && startedAt > 0 && needed <= remaining, "WORKFLOW_BUDGET_EXHAUSTED");
}
function checkGateAEnvelope(startedAt, reservedMs = 0, now = Date.now()) {
  checkEnvelope(gateAPlan(), startedAt, reservedMs, now);
}

function writeEvidence(evidence, status) {
  const artifact = path.join(temp, "cine026-qualification-evidence.json");
  const next = artifact + ".tmp";
  fs.writeFileSync(next, JSON.stringify({ ...evidence, artifactStatus: status }, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(next, artifact);
}

async function qualify(directory) {
  // The run identity binds this artifact to its Actions run, which `aggregate` checks against the GitHub API.
  const evidence = { candidate: sha, workflowSha: process.env.GITHUB_SHA,
    runId: /^\d+$/.test(process.env.GITHUB_RUN_ID ?? "") ? process.env.GITHUB_RUN_ID : null,
    mode: [...workloadModes, "cold-start-probe"].includes(process.env.DISPATCH_MODE) ? process.env.DISPATCH_MODE : "preflight", preflight: { status: "FAIL" },
    gates: { A: "NOT RUN", B: "NOT RUN", C: "NOT RUN", D: "NOT RUN" }, workload: [], verdict: "HOLD" };
  writeEvidence(evidence, "partial");
  try {
    authorize(process.env);
    // `aggregate` belongs to the job without staging access and never reaches this one.
    requireCondition(process.env.DISPATCH_MODE !== "aggregate", "DISPATCH_CONSENT_REFUSED");
    verifyCheckout();
    requireCondition(!cancellation.signal.aborted, "WORKLOAD_INTERRUPTED");
    const stagedWorkload = workloadModes.includes(evidence.mode);
    const jobStartedAt = Number(process.env.CINE026_JOB_STARTED_MS);
    const plan = modePlan(evidence.mode);
    if (stagedWorkload) {
      checkWorkloadBudget(plan[0].gate, jobStartedAt, PREFLIGHT_HEADROOM_MS + WARMUP_HEADROOM_MS, plan[0].requiredMs);
      checkEnvelope(plan, jobStartedAt, PREFLIGHT_HEADROOM_MS + WARMUP_HEADROOM_MS);
    }
    const env = configureStaging(directory, process.env);
    evidence.preflight = { status: "PASS", ...await preflight(env) };
    requireCondition(!cancellation.signal.aborted, "WORKLOAD_INTERRUPTED");
    if (evidence.mode === "cold-start-probe") await runProbeSession(env, evidence);
    if (stagedWorkload) {
      checkWorkloadBudget(plan[0].gate, jobStartedAt, WARMUP_HEADROOM_MS, plan[0].requiredMs);
      const run = async (gate, browser = null, targets = null) => {
        requireCondition(!cancellation.signal.aborted, "WORKLOAD_INTERRUPTED");
        // A per-browser selection (every Gate A workload, a gate-c workload) gets the budget of its declared limits.
        const sourceBound = Boolean(browser && targets);
        const budget = checkWorkloadBudget(gate, jobStartedAt, 0, sourceBound ? requiredExecutionMs(targets) : null);
        const workload = { gate, browser, budget, startedAt: new Date().toISOString() };
        const file = path.join(directory, "playwright.json");
        fs.rmSync(file, { force: true });
        const args = gate === "B" ? ["--worker-qualification"] :
          [...browserArgs(browser, targets, true), "--output", path.join(directory, "browser-output")];
        function checkpoint(state) {
          evidence.activeWorkload = { ...workload, ...state };
          writeEvidence(evidence, "partial");
        }
        checkpoint({});
        const result = await runWorkload(args, { ...env, PLAYWRIGHT_JSON_OUTPUT_FILE: file,
          CINE026_PROGRESS_TITLES: JSON.stringify(targets ?? []) }, budget, checkpoint, warmupEndMs(evidence.warmup));
        const report = gate === "B" ? null : readBrowserReport(parseReport(file), browser ? { [browser]: targets } : fullMatrix);
        evidence.workload.push({ ...workload, ...result,
          missingEvidence: [!result.terminalMilestone && "terminal_milestone", !result.metrics && "terminal_metrics",
            !result.transport && "terminal_transport", result.transport && !hasTransportEvidence(result) && "observed_transport",
            transportProblems(result).length > 0 && "transport_completeness",
            gate === "B" && !nestedEvidence(result) && "nested_streams",
            sourceBound && !progressEvidence(result, targets.length) && "case_progress"].filter(Boolean),
          transportProblems: transportProblems(result),
          recoveredTransport: recoveredTransport(result),
          ...(gate === "B" ? { nestedProblems: nestedProblems(result) } : {}),
          ...(sourceBound ? { progressProblems: progressProblems(result, targets.length) } : {}),
          ...(report ? { report } : {}) });
        delete evidence.activeWorkload;
        fs.rmSync(file, { force: true });
        writeEvidence(evidence, "partial");
        return workloadPasses(gate, result, report, sourceBound ? targets.length : undefined);
      };
      await runWarmedGates(env, evidence, run);
    }
  } catch (error) {
    evidence.failure = { phase: evidence.preflight.status === "PASS" ? "qualification" : "preflight",
      code: preflightCodes.has(error?.message) ? error.message :
        supervisorCodes.has(error?.code) ? error.code : "QUALIFICATION_SETUP_FAILED",
      at: new Date().toISOString() };
  } finally {
    if (evidence.workload.length) evidence.gates.D = evidence.workload.every(verifiedCleanup) ? "PASS" : "UNCONFIRMED";
    evidence.verdict = decideVerdict(evidence, cancellation.signal.aborted);
    evidence.coverage = coverageOf(evidence);
    writeEvidence(evidence, "terminal");
    const summary = summarize(evidence);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    process.stdout.write(summary);
    if (evidence.verdict === "HOLD") process.exitCode = 1;
  }
}

function validateListings(directory) {
  verifyCheckout();
  requireCondition(typeof require(path.join(candidate, "scripts/cine026/run-hosted-staging.cjs")).main === "function" &&
    typeof require(path.join(candidate, "scripts/cine026/transport-diagnostics.cjs")).createTransportDiagnostics === "function",
  "CANDIDATE_SUPERVISOR_UNSUPPORTED");
  const env = configureStaging(directory, process.env, true);
  const playwright = path.join(candidate, "node_modules/playwright/cli.js");
  // The full matrix, the Gate A targets, and each gate-c mode's 13-case selection must list exactly what they name.
  for (const [browser, targets] of [[null, null], ...browserTargets, ...Object.values(GATE_C_MODES).map(browser => [browser, titles])]) {
    const file = path.join(directory, "list.json");
    fs.rmSync(file, { force: true });
    execFileSync(process.execPath, [playwright, "test", "--config=playwright.cine026.staging.config.ts", "--list",
      ...browserArgs(browser, targets)], {
      cwd: candidate, env: { ...env, PLAYWRIGHT_JSON_OUTPUT_FILE: file }, stdio: "pipe", timeout: 30_000,
    });
    const listing = readBrowserReport(parseReport(file), browser ? { [browser]: targets } : fullMatrix, true);
    requireCondition(listing.valid, "STAGING_TEST_INVENTORY_MISMATCH");
    console.log(browser ?? "full matrix", JSON.stringify(listing.counts));
  }
}

// The `aggregate` mode: runs in the job without staging access, after the workflow has downloaded the artifact of each
// requested run into AGGREGATE_DIR/<run id>/. Run metadata comes from the GitHub API with the job's read-only token.
async function runAggregate(env, request = fetch) {
  const ids = parseRunIds(env.AGGREGATE_RUN_IDS);
  requireCondition(ids && env.AGGREGATE_DIR, "AGGREGATE_RUNS_INVALID");
  requireCondition(env.CINE026_GITHUB_TOKEN, "PR_LOOKUP_TOKEN_MISSING");
  const entries = [];
  for (const id of ids) {
    let run = null;
    try {
      const response = await request("https://api.github.com/repos/KaisAbiyyi/cinemania/actions/runs/" + id, {
        headers: { authorization: "Bearer " + env.CINE026_GITHUB_TOKEN, accept: "application/vnd.github+json" },
        redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) run = await response.json();
    } catch { /* recorded as run_metadata_missing */ }
    entries.push({ id, run, evidence: parseReport(path.join(env.AGGREGATE_DIR, id, "cine026-qualification-evidence.json")) });
  }
  const result = aggregate(entries, sha);
  return result;
}

async function main() {
  const mode = process.argv[2];
  if (mode === "aggregate") {
    authorize(process.env);
    requireCondition(process.env.DISPATCH_MODE === "aggregate" && temp, "INVALID_INVOCATION");
    const result = await runAggregate(process.env);
    fs.writeFileSync(path.join(temp, "cine026-aggregate-evidence.json"), JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
    const summary = summarizeAggregate(result);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    process.stdout.write(summary);
    requireCondition(result.verdict !== "HOLD", "AGGREGATE_HOLD");
    return;
  }
  if (mode === "check-pr") {
    verifyCheckout();
    await verifyLivePR(process.env.CINE026_GITHUB_TOKEN);
    return;
  }
  if (mode === "authorize") {
    authorize(process.env);
    verifyCheckout();
    return;
  }
  requireCondition(temp && (mode === "list" || (mode === "run" && process.platform === "linux")), "INVALID_INVOCATION");
  process.umask(0o077);
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => cancellation.abort());
  const directory = fs.mkdtempSync(path.join(temp, "cine026-private-"));
  try {
    if (mode === "list") validateListings(directory);
    else await qualify(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (require.main === module) main().catch(error => {
  const message = error?.message;
  const safe = preflightCodes.has(message) || /^PR_LOOKUP_(?:HTTP_[1-5]\d\d|TOKEN_MISSING|TRANSPORT_FAILED)$/.test(message);
  process.stderr.write((safe ? message : "QUALIFICATION_HARNESS_FAILED") + "\n");
  process.exitCode = 1;
});
module.exports = { CANDIDATE_SHA: sha, RECOVERY, readOutboxMetrics, recoveredTransport, recoveredTransportSummary, summarize, failureSiteText, EXPECTED_NESTED, GATE_C_MODES, GATE_B_ADMITTED, nestedProblems, progressProblems, transportProblems, workloadPasses, warmupEndMs, nestedEvidence, checkGateAEnvelope, checkEnvelope, gateAPlan, modePlan, runAggregate, scopedVerdict, browserArgs, runProbeSession, runWarmupSession, runWarmedGates, coverageOf, runGateSequence, decideVerdict, authorize, verifyLivePR, configureStaging, observeLine, readBrowserReport, verifiedCleanup, stableWorkload };
