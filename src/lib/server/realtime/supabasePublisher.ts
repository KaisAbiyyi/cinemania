import "server-only";
import { PermanentPublicationError, PublicationAuthorizationError, PublicationDeferredError, type RoomHint } from "./dispatch";
import { classifyTransportFailure, connectionFields, emitRealtimeDiagnostic, realtimeDiagnosticsEnabled, roomToken, trackRequestPhase, type TransportCategory } from "./diagnostics";

const AUTHORIZATION_COOLDOWN_MS = 60_000;
// After a timeout, reset or 5xx, stop probing for a few seconds. Each in-flight send holds a pooled
// database connection inside the outbox lock; against a hanging provider and a 2-connection
// session-pool budget, unbounded probing would queue ordinary requests behind provider timeouts.
const PROVIDER_UNAVAILABLE_COOLDOWN_MS = 5_000;
// Fixed by CINE-026/063 qualification: diagnostics must not change this deadline.
const PROVIDER_REQUEST_TIMEOUT_MS = 1_500;
// Hosted qualification saw single provider stalls that outlived the deadline (CINE-026/063, #101). A request that
// timed out, or whose connection was reset or closed, is retried once immediately on the same per-attempt deadline,
// and the outage cooldown starts only when that second attempt fails too. Before, one stall delayed the hint by the
// 5 s cooldown plus the outbox backoff. The hint is idempotent (clients ignore duplicate and stale versions), so a
// duplicate from a request that did arrive late is harmless. Worst case the outbox lock holds its pooled connection
// for twice the deadline, once per cooldown window.
const RETRYABLE_TRANSPORT: ReadonlySet<TransportCategory> = new Set(["client_deadline", "connection_reset", "connection_closed"]);
const MAX_TRANSPORT_TRIES = 2;

/** Server-only factory: callers must keep the key outside client bundles. */
export function createSupabasePublisher(projectUrl: string, secret: string, send: typeof fetch = fetch) {
  let base: URL;
  try {
    base = new URL(projectUrl);
  } catch {
    throw new Error("Invalid Supabase broadcast configuration");
  }
  const hosted = /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(projectUrl);
  const local = process.env.CINEMATCH_ALLOW_LOCAL_REALTIME === "true" &&
    (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") &&
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/?$/i.test(projectUrl) &&
    base.protocol === "http:" && (base.hostname === "localhost" || base.hostname === "127.0.0.1");
  if ((!hosted && !local) || base.username || base.password || base.pathname !== "/" || base.search || base.hash || !secret) {
    throw new Error("Invalid Supabase broadcast configuration");
  }
  let authorizationCooldownUntil = 0;
  let providerUnavailableUntil = 0;
  let nextOutageReport = 0;
  function reportAttemptFailure(kind: "transport" | "status" | "authorization" | "rejected") {
    if (process.env.CINEMATCH_REALTIME_DIAGNOSTICS === "1") {
      console.warn("[CINEMATCH_REALTIME_ATTEMPT_FAILURE]", kind);
    }
  }
  function reportOutage(status?: number) {
    reportAttemptFailure(status === undefined ? "transport" : "status");
    providerUnavailableUntil = Date.now() + PROVIDER_UNAVAILABLE_COOLDOWN_MS;
    if (Date.now() < nextOutageReport) return;
    nextOutageReport = Date.now() + AUTHORIZATION_COOLDOWN_MS;
    console.warn("[CINEMATCH_REALTIME_UNAVAILABLE] Check provider connectivity and pending outbox age.", status ?? "transport");
  }
  return async (hint: RoomHint): Promise<void> => {
    if (Date.now() < authorizationCooldownUntil) throw new PublicationAuthorizationError();
    if (Date.now() < providerUnavailableUntil) throw new PublicationDeferredError();
    const topic = encodeURIComponent(`room:${hint.roomId}`);
    const endpoint = new URL(`/realtime/v1/api/broadcast/${topic}/events/room_changed?private=true`, base);
    let response: Response;
    const diagnostics = realtimeDiagnosticsEnabled();
    let attemptNo = 0;
    let started = 0;
    let startedAt = 0;
    let tracker: ReturnType<typeof trackRequestPhase>;
    for (;;) {
      attemptNo++;
      startedAt = Date.now();
      started = performance.now();
      tracker = trackRequestPhase(endpoint.pathname + endpoint.search);
      try {
        response = await send(endpoint, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json", apikey: secret },
          body: JSON.stringify({ roomId: hint.roomId, version: hint.version }),
          signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS),
        });
        break;
      } catch (error) {
        const failure = classifyTransportFailure(error);
        if (diagnostics) {
          // Diagnostic only: no HTTP response was received, so provider-side processing is unknown.
          emitRealtimeDiagnostic("ATTEMPT", {
            kind: "transport", r: roomToken(hint.roomId), v: hint.version, ms: Math.round(performance.now() - started),
            startedAt: new Date(startedAt).toISOString(), phase: tracker.phase(), ...connectionFields(tracker.connection()),
            try: attemptNo, ...failure,
          });
        }
        if (attemptNo < MAX_TRANSPORT_TRIES && RETRYABLE_TRANSPORT.has(failure.category)) {
          // Counted as a failed attempt, but no cooldown yet: the immediate retry decides whether the provider is out.
          reportAttemptFailure("transport");
          continue;
        }
        reportOutage();
        throw new Error("Realtime provider request failed");
      } finally {
        tracker.done();
      }
    }
    if (diagnostics) {
      emitRealtimeDiagnostic("ATTEMPT", {
        kind: "http", r: roomToken(hint.roomId), v: hint.version, ms: Math.round(performance.now() - started),
        startedAt: new Date(startedAt).toISOString(), status: response.status, ...connectionFields(tracker.connection()),
        try: attemptNo,
      });
    }
    void response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) {
      reportAttemptFailure("authorization");
      if (Date.now() >= authorizationCooldownUntil) {
        authorizationCooldownUntil = Date.now() + AUTHORIZATION_COOLDOWN_MS;
        console.error("[CINEMATCH_REALTIME_AUTH] Check publisher key, project origin and broadcast permissions.", response.status);
      }
      throw new PublicationAuthorizationError();
    }
    if (response.status === 413) {
      reportAttemptFailure("rejected");
      throw new PermanentPublicationError("Realtime event too large");
    }
    if (!response.ok) {
      reportOutage(response.status);
      throw new Error(`Realtime broadcast failed (${response.status})`);
    }
  };
}
