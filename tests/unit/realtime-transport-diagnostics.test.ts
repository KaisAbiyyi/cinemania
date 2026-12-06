// @vitest-environment node
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { dispatchPendingEvents } from "@/lib/server/realtime/dispatch";
import { classifyTransportFailure, trackRequestPhase } from "@/lib/server/realtime/diagnostics";
import { createSupabasePublisher } from "@/lib/server/realtime/supabasePublisher";

const requireLocal = createRequire(import.meta.url);
const { createTransportDiagnostics } = requireLocal("../../scripts/cine026/transport-diagnostics.cjs");
const { sanitizeLine } = requireLocal("../../scripts/cine026-actions/nested-stream-lines.cjs");
const { observeLine, recoveredTransport, stableWorkload, summarize } = requireLocal("../../scripts/cine026-actions/qualification.cjs");
const { REQUIRED } = requireLocal("../../scripts/cine026-actions/aggregate.cjs");

const ROOM = "d75a3c4c-c516-4b88-9803-0261932e62ac";
const SECRET = "synthetic-server-key";
const ORIGIN = "https://exampleproject.supabase.co";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function lines(spy: { mock: { calls: unknown[][] } }, tag: string) {
  return spy.mock.calls.map(call => call.join(" ")).filter(line => line.startsWith(`[CINEMATCH_REALTIME_${tag}] `))
    .map(line => JSON.parse(line.slice(line.indexOf("] ") + 2)) as Record<string, unknown>);
}

const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
const fetchFailed = (cause: unknown) => Object.assign(new TypeError("fetch failed"), { cause });
const coded = (code: string) => Object.assign(new Error("private detail 10.0.0.1"), { code });

it.each([
  [timeout, "client_deadline", undefined],
  [Object.assign(new Error("x"), { name: "AbortError" }), "client_abort", undefined],
  [fetchFailed(coded("ENOTFOUND")), "dns_failure", "ENOTFOUND"],
  [fetchFailed(coded("UND_ERR_CONNECT_TIMEOUT")), "connect_timeout", "UND_ERR_CONNECT_TIMEOUT"],
  [fetchFailed(Object.assign(new AggregateError([coded("ECONNREFUSED")]), { code: undefined })), "connect_unreachable", "ECONNREFUSED"],
  [fetchFailed(coded("ECONNRESET")), "connection_reset", "ECONNRESET"],
  [fetchFailed(coded("UND_ERR_SOCKET")), "connection_closed", "UND_ERR_SOCKET"],
  [fetchFailed(coded("UND_ERR_HEADERS_TIMEOUT")), "response_timeout", "UND_ERR_HEADERS_TIMEOUT"],
  [fetchFailed(coded("CERT_HAS_EXPIRED")), "tls_failure", "CERT_HAS_EXPIRED"],
  [fetchFailed(new Error("unexpected redirect")), "unexpected_redirect", undefined],
  [fetchFailed(coded("not a safe code!")), "unknown_fetch_failure", undefined],
  ["not an error", "unknown_fetch_failure", undefined],
])("classifies a rejected fetch into a fixed category and allowlisted code", (error, category, code) => {
  const result = classifyTransportFailure(error);
  expect(result.category).toBe(category);
  expect(result.code).toBe(code);
  expect(JSON.stringify(result)).not.toMatch(/private detail|10\.0\.0\.1/);
});

it("emits nothing unless diagnostics are explicitly enabled", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const publish = createSupabasePublisher(ORIGIN, SECRET, async () => { throw timeout; });
  await expect(publish({ roomId: ROOM, version: 1 })).rejects.toThrow("Realtime provider request failed");
  expect(lines(warn, "ATTEMPT")).toEqual([]);
});

it("records a sanitized transport failure without credentials, URLs, room identifiers or payloads", async () => {
  vi.stubEnv("CINEMATCH_REALTIME_DIAGNOSTICS", "1");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const publish = createSupabasePublisher(ORIGIN, SECRET, async () => { throw fetchFailed(coded("ECONNRESET")); });
  await expect(publish({ roomId: ROOM, version: 8 })).rejects.toThrow("Realtime provider request failed");
  // A reset is retried once at once, so there are two attempts of the same publish, numbered by `try`.
  const [record, retried] = lines(warn, "ATTEMPT");
  expect(lines(warn, "ATTEMPT")).toHaveLength(2);
  expect(retried).toMatchObject({ kind: "transport", try: 2, category: "connection_reset" });
  expect(record).toMatchObject({ kind: "transport", v: 8, category: "connection_reset", code: "ECONNRESET", phase: "unobserved", try: 1 });
  expect(record.r).toMatch(/^[0-9a-f]{8}$/);
  expect(Number.isInteger(record.ms)).toBe(true);
  const everything = warn.mock.calls.flat().join("\n");
  expect(everything).not.toContain(ROOM);
  expect(everything).not.toContain(SECRET);
  expect(everything).not.toMatch(/supabase\.co|apikey|authorization|private detail|10\.0\.0\.1/i);
  // The legacy gate counter sees every failed attempt, including the one that is retried.
  expect(warn.mock.calls.map(call => call.join(" ")).filter(line => line.startsWith("[CINEMATCH_REALTIME_ATTEMPT_FAILURE] transport"))).toHaveLength(2);
});

it("records successful and non-2xx responses so near-deadline latency is visible", async () => {
  vi.stubEnv("CINEMATCH_REALTIME_DIAGNOSTICS", "1");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let status = 202;
  const publish = createSupabasePublisher(ORIGIN, SECRET, async () => new Response(null, { status }));
  await publish({ roomId: ROOM, version: 2 });
  status = 503;
  await expect(publish({ roomId: ROOM, version: 3 })).rejects.toThrow("Realtime broadcast failed (503)");
  expect(lines(warn, "ATTEMPT")).toMatchObject([{ kind: "http", status: 202, v: 2 }, { kind: "http", status: 503, v: 3 }]);
});

it("adds only a reuse enumeration and small integers to attempt records", async () => {
  vi.stubEnv("CINEMATCH_REALTIME_DIAGNOSTICS", "1");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const publish = createSupabasePublisher(ORIGIN, SECRET, async () => new Response(null, { status: 202 }));
  await publish({ roomId: ROOM, version: 4 });
  const [record] = lines(warn, "ATTEMPT");
  // A stubbed fetch opens no socket, so reuse is honestly reported as unobserved.
  expect(record).toMatchObject({ kind: "http", conn: "unobserved" });
  expect(record).not.toHaveProperty("connAgeMs");
  expect(JSON.stringify(record)).not.toMatch(/socket|address|port|127\.0\.0\.1/i);
});

it("keeps the publisher request deadline at 1500 ms", async () => {
  const timer = vi.spyOn(AbortSignal, "timeout");
  const publish = createSupabasePublisher(ORIGIN, SECRET, async () => new Response(null, { status: 202 }));
  await publish({ roomId: ROOM, version: 1 });
  expect(timer).toHaveBeenCalledWith(1500);
});

it("an unfinished attempt reaches the outbox retry path without changing ordering or retry scheduling", async () => {
  vi.stubEnv("CINEMATCH_REALTIME_DIAGNOSTICS", "1");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const steps: string[] = [];
  const sends: number[] = [];
  const event = { id: "evt-8", version: 8, retryCount: 0 };
  const store = {
    withRoomLock: async <T>(_room: string, work: (outbox: import("@/lib/server/realtime/dispatch").LockedOutbox) => Promise<T>) => work({
      readyHead: async () => (event.retryCount < 99 ? event : undefined),
      markDispatched: async (id: string) => { steps.push(`marked:${id}`); event.retryCount = 100; },
      recordFailure: async (id: string) => { steps.push(`failed:${id}`); event.retryCount++; },
    }),
  };
  let calls = 0;
  const publish = async (hint: { roomId: string; version: number }) => {
    sends.push(hint.version);
    if (++calls === 1) throw new Error("Realtime provider request failed");
  };
  expect(await dispatchPendingEvents(ROOM, store, publish)).toBe(false);
  expect(await dispatchPendingEvents(ROOM, store, publish)).toBe(true);
  expect(sends).toEqual([8, 8]);
  expect(steps).toEqual(["failed:evt-8", "marked:evt-8"]);
  const outbox = lines(warn, "OUTBOX");
  expect(outbox).toMatchObject([
    { v: 8, attempt: 1, outcome: "retry_scheduled" },
    { v: 8, attempt: 2, outcome: "marked" },
  ]);
  expect(warn.mock.calls.flat().join("\n")).not.toContain(ROOM);
});

it("aggregates only allowlisted fields and joins a failed attempt to its outbox resolution", () => {
  let clock = 1_000;
  const aggregate = createTransportDiagnostics(() => clock);
  const token = "0a1b2c3d";
  aggregate.observe(`[CINEMATCH_REALTIME_ATTEMPT] ${JSON.stringify({ kind: "http", r: token, v: 7, ms: 220, status: 202, startedAt: "2026-11-24T00:00:00.000Z" })}`);
  aggregate.observe(`[CINEMATCH_REALTIME_ATTEMPT] ${JSON.stringify({
    kind: "transport", r: token, v: 8, ms: 1502, startedAt: "2026-11-24T00:00:01.000Z", phase: "request_written_awaiting_response",
    category: "client_deadline", message: "secret", url: "https://exampleproject.supabase.co/x",
    conn: "reused", connAgeMs: 41_000, sinceLastUseMs: 9_000,
  })}`);
  clock = 1_100;
  aggregate.observe(`[CINEMATCH_REALTIME_OUTBOX] ${JSON.stringify({ r: token, v: 8, attempt: 1, outcome: "retry_scheduled" })}`);
  clock = 2_000;
  for (let i = 0; i < 6; i++) aggregate.observe(`[CINEMATCH_REALTIME_OUTBOX] ${JSON.stringify({ r: token, v: 8, attempt: 2, outcome: "deferred" })}`);
  clock = 7_400;
  aggregate.observe(`[CINEMATCH_REALTIME_OUTBOX] ${JSON.stringify({ r: token, v: 8, attempt: 2, outcome: "marked" })}`);
  aggregate.observe("[CINEMATCH_REALTIME_ATTEMPT] {not json");
  aggregate.observe(`[CINEMATCH_REALTIME_ATTEMPT] ${JSON.stringify({ kind: "transport", r: "../etc", v: 1, ms: 1, phase: "unobserved", category: "dns_failure" })}`);
  const summary = aggregate.summary();
  expect(summary.http).toMatchObject({ count: 1, okCount: 1, maxMs: 220 });
  expect(summary.outcomes).toEqual({ marked: 1, retry_scheduled: 1, deferred: 6, permanent_rejection: 0 });
  expect(summary.failures).toEqual([{
    category: "client_deadline", code: null, phase: "request_written_awaiting_response", ms: 1502, version: 8,
    startedAt: "2026-11-24T00:00:01.000Z", httpResponseReceived: false,
    connection: { reuse: "reused", ageMs: 41_000, sinceLastUseMs: 9_000 }, try: null,
    outbox: [
      { outcome: "retry_scheduled", attempt: 1, count: 1, observedAfterFailureMs: 100 },
      { outcome: "deferred", attempt: 2, count: 6, observedAfterFailureMs: 1000 },
      { outcome: "marked", attempt: 2, count: 1, observedAfterFailureMs: 6400 },
    ],
  }]);
  expect(JSON.stringify(summary)).not.toMatch(/secret|supabase\.co|0a1b2c3d/);
});

it("carries the try number, counts second tries that succeed, and resolves every failure that shares a room and version", () => {
  let clock = 1_000;
  const aggregate = createTransportDiagnostics(() => clock);
  const token = "0a1b2c3d";
  const failed = (tryNo: unknown, ms = 1501) => aggregate.observe(`[CINEMATCH_REALTIME_ATTEMPT] ${JSON.stringify({
    kind: "transport", r: token, v: 16, ms, startedAt: "2026-12-04T14:02:25.739Z", phase: "request_written_awaiting_response",
    category: "client_deadline", try: tryNo })}`);
  failed(1);
  clock = 1_050;
  failed(1);            // a second process failed the same version
  failed("2");          // not an integer 1 or 2: treated as unknown
  clock = 2_000;
  aggregate.observe(`[CINEMATCH_REALTIME_ATTEMPT] ${JSON.stringify({ kind: "http", r: token, v: 16, ms: 380, status: 202, try: 2 })}`);
  aggregate.observe(`[CINEMATCH_REALTIME_ATTEMPT] ${JSON.stringify({ kind: "http", r: token, v: 17, ms: 300, status: 202, try: 1 })}`);
  aggregate.observe(`[CINEMATCH_REALTIME_ATTEMPT] ${JSON.stringify({ kind: "http", r: token, v: 18, ms: 300, status: 503, try: 2 })}`);
  clock = 2_500;
  aggregate.observe(`[CINEMATCH_REALTIME_OUTBOX] ${JSON.stringify({ r: token, v: 16, attempt: 1, outcome: "marked" })}`);
  const summary = aggregate.summary();
  expect(summary.secondTryOk).toBe(1);
  expect(summary.failures.map((failure: { try: number | null }) => failure.try)).toEqual([1, 1, null]);
  // Each failure keeps its own clock, and every one of them sees the terminal outcome.
  expect(summary.failures.map((failure: { outbox: { outcome: string; observedAfterFailureMs: number }[] }) => failure.outbox)).toEqual([
    [{ outcome: "marked", attempt: 1, count: 1, observedAfterFailureMs: 1500 }],
    [{ outcome: "marked", attempt: 1, count: 1, observedAfterFailureMs: 1450 }],
    [{ outcome: "marked", attempt: 1, count: 1, observedAfterFailureMs: 1450 }],
  ]);
});

it("buckets latency by connection reuse and treats unknown values as unobserved", () => {
  const aggregate = createTransportDiagnostics();
  const http = (extra: Record<string, unknown>, ms: number) =>
    aggregate.observe(`[CINEMATCH_REALTIME_ATTEMPT] ${JSON.stringify({ kind: "http", r: "0a1b2c3d", v: 1, ms, status: 202, ...extra })}`);
  http({ conn: "new", connAgeMs: 0 }, 300);
  http({ conn: "reused", connAgeMs: 5_000, sinceLastUseMs: 3_000 }, 120);
  http({ conn: "reused", connAgeMs: 30_000, sinceLastUseMs: 12_000 }, 640);
  http({ conn: "someone-elses-value", connAgeMs: -1, sinceLastUseMs: 1.5 }, 80);
  http({}, 90);
  expect(aggregate.summary().connections).toEqual({
    new: { count: 1, maxMs: 300, over500Ms: 0, maxSinceLastUseMs: 0 },
    reused: { count: 2, maxMs: 640, over500Ms: 1, maxSinceLastUseMs: 12_000 },
    unobserved: { count: 2, maxMs: 90, over500Ms: 0, maxSinceLastUseMs: 0 },
  });
  expect(aggregate.summary().http).toMatchObject({ count: 5, okCount: 5, maxMs: 640 });
});

let server: Server | undefined;
afterEach(async () => { await new Promise(resolve => (server ? server.close(resolve) : resolve(undefined))); server = undefined; });

it("observes real undici request progress for a request that is written but never answered", async () => {
  vi.stubEnv("CINEMATCH_REALTIME_DIAGNOSTICS", "1");
  server = createServer(() => { /* accept the request, never respond */ });
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const url = new URL(`http://127.0.0.1:${port}/realtime/v1/api/broadcast/room%3Asynthetic/events/room_changed?private=true`);
  const tracker = trackRequestPhase(url.pathname + url.search);
  const outcome = await fetch(url, { method: "POST", body: "{}", signal: AbortSignal.timeout(300) }).then(() => "response", error => error);
  expect(outcome.name).toBe("TimeoutError");
  expect(tracker.phase()).toBe("request_written_awaiting_response");
  tracker.done();
  expect(tracker.phase()).toBe("unobserved");
});

it("distinguishes a refused connection from an unanswered request", async () => {
  vi.stubEnv("CINEMATCH_REALTIME_DIAGNOSTICS", "1");
  const closed = createServer();
  await new Promise<void>(resolve => closed.listen(0, "127.0.0.1", resolve));
  const { port } = closed.address() as { port: number };
  await new Promise(resolve => closed.close(resolve));
  const url = new URL(`http://127.0.0.1:${port}/p?private=true`);
  const tracker = trackRequestPhase(url.pathname + url.search);
  const error = await fetch(url, { method: "POST", body: "{}", signal: AbortSignal.timeout(1000) }).then(() => undefined, caught => caught);
  expect(classifyTransportFailure(error)).toMatchObject({ category: "connect_unreachable", code: "ECONNREFUSED" });
  expect(tracker.phase()).toBe("connecting_or_queued");
  tracker.done();
});

it("observes a new, then a reused, real connection without identifying it", async () => {
  vi.stubEnv("CINEMATCH_REALTIME_DIAGNOSTICS", "1");
  server = createServer((_request, response) => { response.writeHead(202, { connection: "keep-alive" }); response.end(); });
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const url = new URL(`http://127.0.0.1:${port}/realtime/v1/api/broadcast/room%3Areuse/events/room_changed?private=true`);
  const call = async () => {
    const tracker = trackRequestPhase(url.pathname + url.search);
    try {
      const response = await fetch(url, { method: "POST", body: "{}", signal: AbortSignal.timeout(2000) });
      await response.arrayBuffer();
    } finally { tracker.done(); }
    return tracker.connection();
  };
  const first = await call();
  await new Promise(resolve => setTimeout(resolve, 60));
  const second = await call();
  expect(first).toMatchObject({ reuse: "new" });
  expect(second.reuse).toBe("reused");
  expect(second.ageMs).toBeGreaterThanOrEqual(60);
  expect(second.sinceLastUseMs).toBeGreaterThanOrEqual(55);
  expect(Object.keys(second).sort()).toEqual(["ageMs", "reuse", "sinceLastUseMs"]);
});

it("a request cancelled by its deadline leaves a connection that the immediate retry replaces", async () => {
  vi.stubEnv("CINEMATCH_REALTIME_DIAGNOSTICS", "1");
  let requests = 0;
  server = createServer((_request, response) => {
    // The first request is accepted and never answered; the retry is answered at once.
    if (++requests === 1) return;
    response.writeHead(202, { connection: "keep-alive" });
    response.end();
  });
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const url = new URL(`http://127.0.0.1:${port}/realtime/v1/api/broadcast/room%3Aretry/events/room_changed?private=true`);
  const attempt = async (deadlineMs: number) => {
    const tracker = trackRequestPhase(url.pathname + url.search);
    try {
      const response = await fetch(url, { method: "POST", body: "{}", signal: AbortSignal.timeout(deadlineMs) });
      await response.arrayBuffer();
      return { ok: true, connection: tracker.connection() };
    } catch (error) {
      return { ok: false, name: (error as Error).name, connection: tracker.connection() };
    } finally { tracker.done(); }
  };
  const first = await attempt(300);
  const second = await attempt(2000);
  expect(first).toMatchObject({ ok: false, name: "TimeoutError" });
  expect(second.ok).toBe(true);
  // The aborted socket was destroyed, so the retry opened a fresh connection instead of reusing it.
  expect(second.connection.reuse).toBe("new");
});

function buildQualificationState(emittedLines: string[]) {
  const diagnostics = createTransportDiagnostics();
  let providerTransport = 0;
  for (const line of emittedLines) {
    const clean = sanitizeLine(line);
    if (!clean) continue;
    // N2 invariant: every real diagnostic emitted by the app/outbox passes the nested sanitizer as a fixed point.
    expect(sanitizeLine(clean)).toBe(clean);
    if (clean === "[CINEMATCH_REALTIME_ATTEMPT_FAILURE] transport") providerTransport++;
    diagnostics.observe(clean);
  }
  const zero = (keys: string) => Object.fromEntries(keys.split(" ").map(key => [key, 0]));
  const state: Record<string, unknown> = {
    exitCode: 0,
    terminalMilestone: true,
    metrics: {
      leaseRelease: "released",
      cleanupVerified: true,
      counts: { ...zero("capacity escapedReset checkedOutReset idleReset lockTimeout providerTransport providerStatus"), providerTransport },
      peaks: zero("pending poison retries oldest_pending_ms advisory_waiters idle_transactions other_role_sessions"),
      final: zero("rooms participants votes events pending poison retries oldest_pending_ms advisory_locks advisory_waiters idle_transactions other_role_sessions other_role_nonidle_sessions"),
    },
  };
  const summary = diagnostics.summary();
  observeLine(state, "CINE026_TRANSPORT_DIAGNOSTICS " + JSON.stringify(summary));
  return { state, summary };
}

it("AC5 offline fault injection: attempt 1 real 1500 ms timeout recovers on immediate retry 2 and passes recovered-transport-v1 end-to-end", async () => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("CINEMATCH_ALLOW_LOCAL_REALTIME", "true");
  vi.stubEnv("CINEMATCH_REALTIME_DIAGNOSTICS", "1");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  let requests = 0;
  server = createServer((_request, response) => {
    // Request #1 hangs past the real 1500 ms publisher deadline; immediate retry #2 gets HTTP 202.
    if (++requests === 1) return;
    response.writeHead(202, { connection: "keep-alive" });
    response.end();
  });
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };

  const publish = createSupabasePublisher(`http://127.0.0.1:${port}`, SECRET);
  let dispatched = false;
  let failureCount = 0;
  const store = {
    withRoomLock: async <T>(_room: string, work: (outbox: import("@/lib/server/realtime/dispatch").LockedOutbox) => Promise<T>) => work({
      readyHead: async () => (dispatched ? undefined : { id: "evt-timeout-16", version: 16, retryCount: failureCount }),
      markDispatched: async () => { dispatched = true; },
      recordFailure: async () => { failureCount++; },
    }),
  };

  expect(await dispatchPendingEvents(ROOM, store, publish)).toBe(true);
  expect(requests).toBe(2);
  expect(dispatched).toBe(true);
  expect(failureCount).toBe(0);

  const emitted = warn.mock.calls.map(call => call.join(" "));
  const { state, summary } = buildQualificationState(emitted);
  expect(summary.http).toMatchObject({ count: 1, okCount: 1, nonOkCount: 0 });
  expect(summary.secondTryOk).toBe(1);
  expect(summary.failures).toHaveLength(1);
  expect(summary.failures[0]).toMatchObject({ category: "client_deadline", try: 1, version: 16 });
  expect(summary.failures[0].outbox).toEqual([
    expect.objectContaining({ outcome: "marked", attempt: 1, count: 1 }),
  ]);

  const rec = recoveredTransport(state);
  expect(rec).toMatchObject({ count: 1, rule: "recovered-transport-v1" });
  expect(rec.maxRecoveryMs).toBeLessThanOrEqual(10_000);
  expect(stableWorkload(state)).toBe(true);

  const text = summarize({
    candidate: "3690ba9575ea8f39680a0533c38c004722dda621",
    mode: "gate-b-only",
    preflight: { status: "PASS" },
    gates: { A: "NOT RUN", B: "PASS", C: "NOT RUN", D: "PASS" },
    verdict: REQUIRED["gate-b-only"].verdict,
    workload: [{ gate: "B", exitCode: 0, recoveredTransport: rec }],
  });
  expect(text).toContain("Recovered transport: 1 (max recovery ");
  expect(text).toContain("Verdict: " + REQUIRED["gate-b-only"].verdict);
}, 15_000);

it("AC5 offline fault injection: attempt 1 socket reset recovers on immediate retry 2, while double reset fails recovered-transport-v1", async () => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("CINEMATCH_ALLOW_LOCAL_REALTIME", "true");
  vi.stubEnv("CINEMATCH_REALTIME_DIAGNOSTICS", "1");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  let mode: "recover" | "fail-both" = "recover";
  let requests = 0;
  server = createServer((request, response) => {
    requests++;
    if (mode === "fail-both" || requests === 1) {
      request.socket.destroy();
      return;
    }
    response.writeHead(202);
    response.end();
  });
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };

  // Case 1: attempt 1 reset -> attempt 2 HTTP 202 -> PASS recovered-transport-v1.
  const publishOk = createSupabasePublisher(`http://127.0.0.1:${port}`, SECRET);
  let dispatched = false;
  const storeOk = {
    withRoomLock: async <T>(_room: string, work: (outbox: import("@/lib/server/realtime/dispatch").LockedOutbox) => Promise<T>) => work({
      readyHead: async () => (dispatched ? undefined : { id: "evt-reset-1", version: 4, retryCount: 0 }),
      markDispatched: async () => { dispatched = true; },
      recordFailure: async () => {},
    }),
  };
  expect(await dispatchPendingEvents(ROOM, storeOk, publishOk)).toBe(true);
  expect(requests).toBe(2);
  const passRun = buildQualificationState(warn.mock.calls.map(call => call.join(" ")));
  expect(passRun.summary.secondTryOk).toBe(1);
  expect(["connection_reset", "connection_closed"]).toContain(passRun.summary.failures[0].category);
  expect(passRun.summary.failures[0].try).toBe(1);
  expect(recoveredTransport(passRun.state)).toMatchObject({ count: 1, rule: "recovered-transport-v1" });
  expect(stableWorkload(passRun.state)).toBe(true);

  // Case 2: both tries reset -> outbox retry_scheduled without marked -> FAIL recovered-transport-v1.
  warn.mockClear();
  mode = "fail-both";
  requests = 0;
  const publishFail = createSupabasePublisher(`http://127.0.0.1:${port}`, SECRET);
  let recordedFailures = 0;
  const storeFail = {
    withRoomLock: async <T>(_room: string, work: (outbox: import("@/lib/server/realtime/dispatch").LockedOutbox) => Promise<T>) => work({
      readyHead: async () => ({ id: "evt-reset-2", version: 5, retryCount: recordedFailures }),
      markDispatched: async () => {},
      recordFailure: async () => { recordedFailures++; },
    }),
  };
  expect(await dispatchPendingEvents(ROOM, storeFail, publishFail)).toBe(false);
  expect(requests).toBe(2);
  expect(recordedFailures).toBe(1);
  const failRun = buildQualificationState(warn.mock.calls.map(call => call.join(" ")));
  expect(failRun.summary.failures).toHaveLength(2);
  expect(failRun.summary.failures.map((f: { try: number }) => f.try)).toEqual([1, 2]);
  expect(recoveredTransport(failRun.state)).toBeNull();
  expect(stableWorkload(failRun.state)).toBe(false);
});
