"use strict";

// Aggregates the opt-in `[CINEMATCH_REALTIME_ATTEMPT]` / `[CINEMATCH_REALTIME_OUTBOX]` records emitted by
// the application and worker into a bounded, allowlisted summary. Nothing is copied from the input except
// values that pass the fixed enumerations and numeric checks below.

const CATEGORIES = new Set([
  "client_deadline", "client_abort", "dns_failure", "connect_timeout", "connect_unreachable",
  "connection_reset", "connection_closed", "response_timeout", "tls_failure", "unexpected_redirect",
  "unknown_fetch_failure",
]);
const PHASES = new Set([
  "connecting_or_queued", "request_head_written", "request_written_awaiting_response", "unobserved",
]);
const REUSE = new Set(["new", "reused", "unobserved"]);
const OUTCOMES = new Set(["marked", "retry_scheduled", "deferred", "permanent_rejection"]);
const MAX_FAILURES = 10;
const MAX_OUTBOX_PER_FAILURE = 4;
const LINE = /\[CINEMATCH_REALTIME_(ATTEMPT|OUTBOX)\] (\{[^\n]*\})/;
const nonNegative = value => Number.isSafeInteger(value) && value >= 0;
const stamp = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? value : null;

function createTransportDiagnostics(now = Date.now) {
  const http = { count: 0, okCount: 0, nonOkCount: 0, maxMs: 0, over1000Ms: 0, over1400Ms: 0 };
  const connections = Object.fromEntries([...REUSE].map(kind => [kind, { count: 0, maxMs: 0, over500Ms: 0, maxSinceLastUseMs: 0 }]));
  const failures = [];
  // Several failed attempts can share a room and version (an app and a worker, or a retry), so each key keeps all of them.
  const open = new Map();
  let secondTryOk = 0;
  const outcomes = { marked: 0, retry_scheduled: 0, deferred: 0, permanent_rejection: 0 };
  let omittedFailures = 0;

  // Connection reuse is an enumeration plus small integers; anything else is treated as unobserved.
  function connectionOf(record) {
    const reuse = REUSE.has(record.conn) ? record.conn : "unobserved";
    return {
      reuse,
      ageMs: nonNegative(record.connAgeMs) ? record.connAgeMs : null,
      sinceLastUseMs: nonNegative(record.sinceLastUseMs) ? record.sinceLastUseMs : null,
    };
  }

  // 1 or 2 when the publisher reports which try of one publish this was; null for candidates that predate the field.
  function tryOf(record) {
    return record.try === 1 || record.try === 2 ? record.try : null;
  }

  function attempt(record) {
    if (typeof record.r !== "string" || !/^[0-9a-f]{8}$/.test(record.r) || !nonNegative(record.v) || !nonNegative(record.ms)) return;
    if (record.kind === "http" && Number.isSafeInteger(record.status) && record.status >= 100 && record.status <= 599) {
      http.count++;
      if (record.status >= 200 && record.status < 300) http.okCount++; else http.nonOkCount++;
      http.maxMs = Math.max(http.maxMs, record.ms);
      if (record.try === 2 && record.status >= 200 && record.status < 300) secondTryOk++;
      if (record.ms > 1000) http.over1000Ms++;
      if (record.ms > 1400) http.over1400Ms++;
      const connection = connectionOf(record);
      const bucket = connections[connection.reuse];
      bucket.count++;
      bucket.maxMs = Math.max(bucket.maxMs, record.ms);
      if (record.ms > 500) bucket.over500Ms++;
      if (connection.sinceLastUseMs !== null) bucket.maxSinceLastUseMs = Math.max(bucket.maxSinceLastUseMs, connection.sinceLastUseMs);
    } else if (record.kind === "transport" && CATEGORIES.has(record.category) && PHASES.has(record.phase)) {
      if (failures.length >= MAX_FAILURES) { omittedFailures++; return; }
      const entry = {
        category: record.category,
        code: typeof record.code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(record.code) ? record.code : null,
        phase: record.phase, ms: record.ms, version: record.v, startedAt: stamp(record.startedAt),
        httpResponseReceived: false, connection: connectionOf(record), try: tryOf(record), outbox: [],
      };
      failures.push(entry);
      const key = record.r + ":" + record.v;
      open.set(key, [...(open.get(key) ?? []), { entry, observedAt: now() }]);
    }
  }

  function outbox(record) {
    if (typeof record.r !== "string" || !/^[0-9a-f]{8}$/.test(record.r) || !nonNegative(record.v) ||
      !nonNegative(record.attempt) || !OUTCOMES.has(record.outcome)) return;
    outcomes[record.outcome]++;
    for (const failure of open.get(record.r + ":" + record.v) ?? []) {
      const log = failure.entry.outbox;
      const last = log[log.length - 1];
      if (last && last.outcome === record.outcome && last.attempt === record.attempt) { last.count++; continue; }
      // Repeated deferrals are collapsed; the terminal "marked" outcome is always retained.
      if (log.length < MAX_OUTBOX_PER_FAILURE || record.outcome === "marked") {
        log.push({
          outcome: record.outcome, attempt: record.attempt, count: 1,
          observedAfterFailureMs: Math.max(0, now() - failure.observedAt),
        });
      }
    }
  }

  return {
    observe(line) {
      const match = LINE.exec(line);
      if (!match) return;
      let record;
      try { record = JSON.parse(match[2]); } catch { return; }
      if (typeof record !== "object" || record === null) return;
      if (match[1] === "ATTEMPT") attempt(record); else outbox(record);
    },
    summary() {
      return {
        http: { ...http }, outcomes: { ...outcomes },
        connections: Object.fromEntries(Object.entries(connections).map(([kind, bucket]) => [kind, { ...bucket }])),
        failures: failures.map(failure => ({ ...failure, connection: { ...failure.connection }, outbox: [...failure.outbox] })), omittedFailures,
        secondTryOk,
      };
    },
  };
}

module.exports = { createTransportDiagnostics };
