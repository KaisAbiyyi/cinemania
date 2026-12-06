/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Privacy-bounded outbox contention and delivery diagnostics collector (GH-63 Phase A).
// Explicitly separates:
//   - lock_failures (PostgreSQL 55P03 / outbox_lock_timeout)
//   - provider_failures (transport / HTTP status / authorization / permanent rejection)
//   - oldest_pending_ms (row age from created_at) vs continuous_pending_ms (wall-clock continuous pending span)
//   - retry_count and poison_count
//   - private_ws_delivery_latency_ms (measured directly over authenticated private WebSocket, separate from UI poll)
// Emits fixed enumerations, counters, and bounded timings only; never copies URLs, keys, SQL, or room payloads.

const { createTransportDiagnostics } = require("./transport-diagnostics.cjs");

const PROVIDER_FAILURE_KINDS = new Set(["transport", "status", "authorization", "rejected"]);

function nonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function nonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function createOutboxMetricsCollector(now = () => Date.now()) {
  const transport = createTransportDiagnostics(now);
  let lockFailures = 0;
  const providerFailures = { transport: 0, status: 0, authorization: 0, rejected: 0 };

  let dbSamples = 0;
  let pendingSinceMs = null;
  let oldestPendingPeakMs = 0;
  let oldestPendingFinalMs = 0;
  let continuousPendingPeakMs = 0;
  let continuousPendingFinalMs = 0;
  let retryCountPeak = 0;
  let retryCountFinal = 0;
  let poisonCountPeak = 0;
  let poisonCountFinal = 0;
  let privateWsDeliveryLatency = null;

  function recordLockFailure(count = 1) {
    if (nonNegativeInt(count)) lockFailures += count;
  }

  function recordProviderFailure(kind, count = 1) {
    if (PROVIDER_FAILURE_KINDS.has(kind) && nonNegativeInt(count)) {
      providerFailures[kind] += count;
    }
  }

  function observeLogLine(line) {
    if (typeof line !== "string") return;
    transport.observe(line);
    if (line.includes('"category":"outbox_lock_timeout"')) {
      lockFailures++;
    }
    const attemptFailure = /\[CINEMATCH_REALTIME_ATTEMPT_FAILURE\] (transport|status|authorization|rejected)\b/.exec(line);
    if (attemptFailure) {
      providerFailures[attemptFailure[1]]++;
    }
  }

  function observeDbSample(sample, atMs = now()) {
    if (!sample || typeof sample !== "object") return;
    const pending = nonNegativeInt(sample.pending) ? sample.pending : 0;
    const oldest = nonNegativeNumber(sample.oldestPendingMs) ? Math.round(sample.oldestPendingMs) : 0;
    const retries = nonNegativeInt(sample.retryCount) ? sample.retryCount : 0;
    const poison = nonNegativeInt(sample.poisonCount) ? sample.poisonCount : 0;
    const timestamp = nonNegativeNumber(atMs) ? atMs : now();

    dbSamples++;
    oldestPendingFinalMs = oldest;
    oldestPendingPeakMs = Math.max(oldestPendingPeakMs, oldest);

    if (pending > 0) {
      if (pendingSinceMs === null) {
        pendingSinceMs = timestamp;
        continuousPendingFinalMs = 0;
      } else {
        continuousPendingFinalMs = Math.max(0, Math.round(timestamp - pendingSinceMs));
        continuousPendingPeakMs = Math.max(continuousPendingPeakMs, continuousPendingFinalMs);
      }
    } else {
      pendingSinceMs = null;
      continuousPendingFinalMs = 0;
    }

    retryCountFinal = retries;
    retryCountPeak = Math.max(retryCountPeak, retries);
    poisonCountFinal = poison;
    poisonCountPeak = Math.max(poisonCountPeak, poison);
  }

  function recordPrivateWsLatency(samplesMs, options = {}) {
    if (!Array.isArray(samplesMs)) return;
    const valid = samplesMs.filter(nonNegativeNumber);
    if (!valid.length) return;
    const sorted = [...valid].sort((a, b) => a - b);
    privateWsDeliveryLatency = {
      transport: "private_websocket",
      uiPollFallbackUsed: Boolean(options.uiPollFallbackUsed),
      appHttpReadsDuringWindow: nonNegativeInt(options.appHttpReadsDuringWindow) ? options.appHttpReadsDuringWindow : 0,
      samples: sorted.length,
      min: Number(sorted[0].toFixed(2)),
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      max: Number(sorted[sorted.length - 1].toFixed(2)),
    };
  }

  function summary() {
    const providerTotal = providerFailures.transport + providerFailures.status +
      providerFailures.authorization + providerFailures.rejected;
    return {
      lock_failures: lockFailures,
      provider_failures: {
        total: providerTotal,
        transport: providerFailures.transport,
        status: providerFailures.status,
        authorization: providerFailures.authorization,
        rejected: providerFailures.rejected,
      },
      oldest_pending_ms: { peak: oldestPendingPeakMs, final: oldestPendingFinalMs },
      continuous_pending_ms: { peak: continuousPendingPeakMs, final: continuousPendingFinalMs },
      retry_count: { peak: retryCountPeak, final: retryCountFinal },
      poison_count: { peak: poisonCountPeak, final: poisonCountFinal },
      db_samples: dbSamples,
      private_ws_delivery_latency_ms: privateWsDeliveryLatency ? { ...privateWsDeliveryLatency } : null,
      transport: transport.summary(),
    };
  }

  return {
    recordLockFailure,
    recordProviderFailure,
    observeLogLine,
    observeDbSample,
    recordPrivateWsLatency,
    summary,
  };
}

module.exports = { createOutboxMetricsCollector };
