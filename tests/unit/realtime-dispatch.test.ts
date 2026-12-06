// @vitest-environment node
import { createServer, type Server } from "node:http";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchPendingEvents, PermanentPublicationError, PublicationDeferredError } from "@/lib/server/realtime/dispatch";
import { postgresOutboxStore } from "@/lib/server/realtime/postgresOutbox";
import { createSupabasePublisher } from "@/lib/server/realtime/supabasePublisher";

let server: Server | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await new Promise(resolve => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
});

describe("outbox dispatch", () => {
  it("sends only room and version in order and marks after publication", async () => {
    const steps: string[] = [];
    const events = [{ id: "a", version: 1 }, { id: "b", version: 2 }];
    await dispatchPendingEvents("room-a", {
      withRoomLock: async (_room, work) => work({
        readyHead: async () => events[0],
        markDispatched: async (id) => { steps.push(`marked:${id}`); events.shift(); },
        recordFailure: async () => {},
      }),
    }, async (hint) => { steps.push(JSON.stringify(hint)); });
    expect(steps).toEqual(['{"roomId":"room-a","version":1}', "marked:a", '{"roomId":"room-a","version":2}', "marked:b"]);
  });
  it("does not send later versions after a publish failure", async () => {
    const steps: string[] = [];
    await dispatchPendingEvents("room-a", {
      withRoomLock: async (_room, work) => work({
        readyHead: async () => ({ id: "a", version: 1 }),
        markDispatched: async (id) => { steps.push(`marked:${id}`); },
        recordFailure: async (id) => { steps.push(`failed:${id}`); },
      }),
    }, async (hint) => { steps.push(`send:${hint.version}`); throw new Error("offline"); });
    expect(steps).toEqual(["send:1", "failed:a"]);
  });
  it("distinguishes permanent event rejection from recoverable provider outages", async () => {
    const failures: boolean[] = [];
    const store = { withRoomLock: async <T>(_room: string, work: (outbox: import("@/lib/server/realtime/dispatch").LockedOutbox) => Promise<T>) => work({
      readyHead: async () => ({ id: "a", version: 1 }),
      markDispatched: async () => {},
      recordFailure: async (_id: string, permanent: boolean) => { failures.push(permanent); },
    }) };
    await dispatchPendingEvents("room-a", store, async () => { throw new Error("provider unavailable"); });
    await dispatchPendingEvents("room-a", store, async () => { throw new PermanentPublicationError(); });
    expect(failures).toEqual([false, true]);
  });
  it("keeps a deferred event pending without recording a failure or sending later versions", async () => {
    const steps: string[] = [];
    const sent = await dispatchPendingEvents("room-a", {
      withRoomLock: async (_room, work) => work({
        readyHead: async () => ({ id: "a", version: 1 }),
        markDispatched: async (id) => { steps.push(`marked:${id}`); },
        recordFailure: async (id) => { steps.push(`failed:${id}`); },
      }),
    }, async (hint) => { steps.push(`send:${hint.version}`); throw new PublicationDeferredError(); });
    expect(sent).toBe(false);
    expect(steps).toEqual(["send:1"]);
  });

  it("retries an event rejected with HTTP 422 Missing messages partition through the durable outbox and marks it once 202 returns (GH-81 Phase A)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("CINEMATCH_ALLOW_LOCAL_REALTIME", "true");
    vi.stubEnv("CINEMATCH_REALTIME_DIAGNOSTICS", "1");
    const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    let partitionReady = false;
    let requests = 0;
    const seenVersions: number[] = [];
    server = createServer((req, res) => {
      requests++;
      let raw = "";
      req.on("data", chunk => { raw += chunk; });
      req.on("end", () => {
        try { seenVersions.push((JSON.parse(raw) as { version: number }).version); } catch { /* ignore */ }
        if (!partitionReady) {
          res.writeHead(422, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "UnprocessableEntity: Missing messages partition" }));
          return;
        }
        res.writeHead(202);
        res.end();
      });
    });
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };

    const publish = createSupabasePublisher(`http://127.0.0.1:${port}`, "synthetic-key");
    const rows = [
      { id: "evt-1", version: 1, retryCount: 0, permanentRetries: 0, poison: false, dispatched: false },
      { id: "evt-2", version: 2, retryCount: 0, permanentRetries: 0, poison: false, dispatched: false },
    ];
    const failureFlags: Array<{ id: string; permanent: boolean; authorization: boolean }> = [];
    const store = {
      withRoomLock: async <T>(_room: string, work: (outbox: import("@/lib/server/realtime/dispatch").LockedOutbox) => Promise<T>) => work({
        readyHead: async () => rows.find(r => !r.dispatched && !r.poison),
        markDispatched: async (id: string) => {
          const row = rows.find(r => r.id === id);
          if (row) row.dispatched = true;
        },
        recordFailure: async (id: string, permanent: boolean, authorization: boolean) => {
          failureFlags.push({ id, permanent, authorization });
          const row = rows.find(r => r.id === id);
          if (row) {
            row.retryCount++;
            if (permanent) {
              row.permanentRetries++;
              if (row.permanentRetries >= 3) row.poison = true;
            }
          }
        },
      }),
    };

    // 1. First dispatch hits HTTP 422: scheduled for retry (non-permanent, non-auth), v2 NOT sent yet.
    expect(await dispatchPendingEvents("room-422", store, publish)).toBe(false);
    expect(requests).toBe(1);
    expect(seenVersions).toEqual([1]);
    expect(failureFlags).toEqual([{ id: "evt-1", permanent: false, authorization: false }]);
    expect(rows[0]).toMatchObject({ dispatched: false, poison: false, retryCount: 1, permanentRetries: 0 });
    expect(rows[1].dispatched).toBe(false);

    // 2. Retry tick during the unchanged 5 s outage cooldown defers without recording another DB failure.
    clock.mockReturnValue(12_000);
    expect(await dispatchPendingEvents("room-422", store, publish)).toBe(false);
    expect(requests).toBe(1);
    expect(rows[0].retryCount).toBe(1);

    // 3. Partition finishes migrating; once cooldown expires, v1 retries -> HTTP 202 -> marked, then v2 -> HTTP 202 -> marked.
    partitionReady = true;
    clock.mockReturnValue(15_001);
    expect(await dispatchPendingEvents("room-422", store, publish)).toBe(true);
    expect(requests).toBe(3);
    expect(seenVersions).toEqual([1, 1, 2]);
    expect(rows.every(r => r.dispatched && !r.poison)).toBe(true);

    const outboxRecords = warn.mock.calls
      .map(call => call.join(" "))
      .filter(line => line.startsWith("[CINEMATCH_REALTIME_OUTBOX] "))
      .map(line => JSON.parse(line.slice(line.indexOf("] ") + 2)) as { v: number; attempt: number; outcome: string });
    expect(outboxRecords).toMatchObject([
      { v: 1, attempt: 1, outcome: "retry_scheduled" },
      { v: 1, attempt: 2, outcome: "deferred" },
      { v: 1, attempt: 2, outcome: "marked" },
      { v: 2, attempt: 1, outcome: "marked" },
    ]);
  });

  it("postgresOutboxStore never marks repeated HTTP 422 rejections as permanent/poison, preserves 1s..60s backoff, and holds zero DB connections during HTTP (GH-81 Phase A / GH-63 Phase C)", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let status = 422;
    let leaseSeq = 0;
    const eventsOrder: string[] = [];
    const send = vi.fn(async () => {
      eventsOrder.push("http_send");
      return new Response(
        status === 422 ? JSON.stringify({ message: "UnprocessableEntity: Missing messages partition" }) : null,
        { status },
      );
    });
    const publish = createSupabasePublisher("https://exampleproject.supabase.co", "synthetic-key", send as unknown as typeof fetch);

    const row = { id: "42", version: 1, retryCount: 0, dispatched: false, retryNotBefore: "-infinity" };
    const failureUpdates: unknown[][] = [];
    const markedUpdates: unknown[][] = [];
    const pool = {
      connect: vi.fn(async () => { throw new Error("pool.connect must not be held for leased dispatch"); }),
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("pg_try_advisory_xact_lock")) {
          eventsOrder.push("db_claim");
          if (row.dispatched) {
            return { rows: [{ locked: true, hasPending: false, id: null, version: null, retryCount: null, previousRetryNotBefore: null, leaseUntil: null }] };
          }
          const prev = row.retryNotBefore;
          const lease = `2026-12-06T10:00:0${++leaseSeq}.000000Z`;
          row.retryNotBefore = lease;
          return { rows: [{ locked: true, hasPending: true, id: row.id, version: row.version, retryCount: row.retryCount, previousRetryNotBefore: prev, leaseUntil: lease }] };
        }
        if (sql.includes("SET retry_count")) {
          eventsOrder.push("db_failure");
          failureUpdates.push(params ?? []);
          row.retryCount++;
          row.retryNotBefore = "-infinity";
          return { rows: [] };
        }
        if (sql.includes("SET dispatched = TRUE")) {
          eventsOrder.push("db_mark");
          markedUpdates.push(params ?? []);
          row.dispatched = true;
          return { rows: [] };
        }
        return { rows: [] };
      }),
    } as unknown as Pool;
    const store = postgresOutboxStore(pool, "public");

    // Even 3 consecutive HTTP 422 responses record permanent=false, initialDelay=1s, maxDelay=60s + exact lease fencing (never poisoned).
    for (let i = 0; i < 3; i++) {
      clock.mockReturnValue(10_000 + i * 6_000);
      expect(await dispatchPendingEvents("room-pg-422", store, publish)).toBe(false);
    }
    expect(pool.connect).not.toHaveBeenCalled();
    expect(failureUpdates).toEqual([
      ["room-pg-422", "42", false, 1, 60, "2026-12-06T10:00:01.000000Z"],
      ["room-pg-422", "42", false, 1, 60, "2026-12-06T10:00:02.000000Z"],
      ["room-pg-422", "42", false, 1, 60, "2026-12-06T10:00:03.000000Z"],
    ]);
    expect(markedUpdates).toEqual([]);

    // Once the partition exists and HTTP 202 returns, postgresOutboxStore claims -> publishes outside DB -> marks dispatched.
    status = 202;
    clock.mockReturnValue(30_000);
    expect(await dispatchPendingEvents("room-pg-422", store, publish)).toBe(true);
    expect(markedUpdates).toEqual([["room-pg-422", "42"]]);
    expect(row.dispatched).toBe(true);
    expect(eventsOrder.slice(-4)).toEqual(["db_claim", "http_send", "db_mark", "db_claim"]);
  });

  it("short-lease dispatch releases lease on PublicationDeferredError and ack loss, fences stale workers, and rejects invalid lease bounds (GH-63 Phase C)", async () => {
    const dummyPool = { query: vi.fn() } as unknown as Pool;
    for (const bad of [0, -1, 0.05, 31, Number.NaN, Infinity]) {
      expect(() => postgresOutboxStore(dummyPool, "public", { claimLeaseSeconds: bad })).toThrow("Invalid outbox claim lease");
    }

    // 1. PublicationDeferredError restores previousRetryNotBefore fenced by leaseUntil without recording a failure.
    const releaseCalls: unknown[][] = [];
    const failureCalls: unknown[][] = [];
    const pool = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("pg_try_advisory_xact_lock")) {
          return {
            rows: [{
              locked: true,
              hasPending: true,
              id: "7",
              version: 1,
              retryCount: 0,
              previousRetryNotBefore: "-infinity",
              leaseUntil: "2026-12-06T10:05:00.000000Z",
            }],
          };
        }
        if (sql.includes("SET retry_not_before = $3::timestamptz")) {
          releaseCalls.push(params ?? []);
          return { rows: [] };
        }
        if (sql.includes("SET retry_count")) {
          failureCalls.push(params ?? []);
          return { rows: [] };
        }
        return { rows: [] };
      }),
    } as unknown as Pool;
    const store = postgresOutboxStore(pool, "public");
    expect(await dispatchPendingEvents("room-defer", store, async () => { throw new PublicationDeferredError(); })).toBe(false);
    expect(failureCalls).toEqual([]);
    expect(releaseCalls).toEqual([["room-defer", "7", "-infinity", "2026-12-06T10:05:00.000000Z"]]);

    // 2. Acknowledgement loss after publish triggers best-effort fenced releaseLease and preserves original error.
    const ackError = new Error("synthetic db ack failure");
    const ackReleases: unknown[][] = [];
    const ackPool = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("pg_try_advisory_xact_lock")) {
          return {
            rows: [{
              locked: true,
              hasPending: true,
              id: "8",
              version: 2,
              retryCount: 0,
              previousRetryNotBefore: "-infinity",
              leaseUntil: "2026-12-06T10:06:00.000000Z",
            }],
          };
        }
        if (sql.includes("SET dispatched = TRUE")) throw ackError;
        if (sql.includes("SET retry_not_before = $3::timestamptz")) {
          ackReleases.push(params ?? []);
          throw new Error("secondary release failure must not mask primary ack error");
        }
        return { rows: [] };
      }),
    } as unknown as Pool;
    await expect(dispatchPendingEvents("room-ack", postgresOutboxStore(ackPool, "public"), async () => {})).rejects.toBe(ackError);
    expect(ackReleases).toEqual([["room-ack", "8", "-infinity", "2026-12-06T10:06:00.000000Z"]]);

    // 3. claimHead returns busy when advisory try-lock is contended or head is already leased, and idle when drained.
    const states = [
      { locked: false, hasPending: false, id: null, version: null, retryCount: null, previousRetryNotBefore: null, leaseUntil: null },
      { locked: true, hasPending: true, id: null, version: null, retryCount: null, previousRetryNotBefore: null, leaseUntil: null },
      { locked: true, hasPending: false, id: null, version: null, retryCount: null, previousRetryNotBefore: null, leaseUntil: null },
    ];
    const statePool = { query: vi.fn(async () => ({ rows: [states.shift()!] })) } as unknown as Pool;
    const stateStore = postgresOutboxStore(statePool, "public");
    expect(await dispatchPendingEvents("room-state", stateStore, async () => { throw new Error("must not publish"); })).toBe(false);
    expect(await dispatchPendingEvents("room-state", stateStore, async () => { throw new Error("must not publish"); })).toBe(false);
    expect(await dispatchPendingEvents("room-state", stateStore, async () => { throw new Error("must not publish"); })).toBe(true);
  });
});
