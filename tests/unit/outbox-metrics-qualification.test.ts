// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoomReconciler } from "@/lib/realtime/roomReconciler";
import {
  dispatchPendingEvents,
  PermanentPublicationError,
  type LockedOutbox,
  type OutboxStore,
} from "@/lib/server/realtime/dispatch";
import { dispatchFailureCategory, notifyAfterCommit } from "@/lib/server/realtime/notifyAfterCommit";
import { createSupabasePublisher } from "@/lib/server/realtime/supabasePublisher";
import { startOutboxWorker } from "@/lib/server/realtime/worker";

const requireLocal = createRequire(import.meta.url);
const { createOutboxMetricsCollector } = requireLocal("../../scripts/cine026/outbox-metrics.cjs");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GH-63 Phase A: separated outbox diagnostics and local contention/recovery invariants", () => {
  it("separates lock_failures, provider_failures, oldest_pending_ms vs continuous_pending_ms, retry/poison, and private WS latency without leaking PII", () => {
    let clock = 10_000;
    const collector = createOutboxMetricsCollector(() => clock);
    const canary = "SECRET-ROOM-TOKEN-hunter2";

    // Log lines: lock contention vs provider transport/status/auth/rejected failures
    collector.observeLogLine('Room notification dispatch failed; retry remains pending. {"category":"outbox_lock_timeout"}');
    collector.observeLogLine('Room notification dispatch failed; retry remains pending. {"category":"outbox_lock_timeout"}');
    collector.observeLogLine("[CINEMATCH_REALTIME_ATTEMPT_FAILURE] transport");
    collector.observeLogLine("[CINEMATCH_REALTIME_ATTEMPT_FAILURE] status");
    collector.observeLogLine("[CINEMATCH_REALTIME_ATTEMPT_FAILURE] rejected");
    collector.observeLogLine(`[CINEMATCH_REALTIME_ATTEMPT] ${JSON.stringify({ kind: "http", r: "0a1b2c3d", v: 1, ms: 42, status: 202, room: canary })}`);
    collector.observeLogLine(`[CINEMATCH_REALTIME_OUTBOX] ${JSON.stringify({ r: "0a1b2c3d", v: 1, attempt: 1, outcome: "marked", secret: canary })}`);

    // Pre-lock created_at spike cleared by next poll: oldest_pending_ms peak is 8500 ms, continuous_pending_ms stays 0 ms.
    collector.observeDbSample({ pending: 2, oldestPendingMs: 8_500, retryCount: 0, poisonCount: 0 }, 10_000);
    collector.observeDbSample({ pending: 0, oldestPendingMs: 0, retryCount: 0, poisonCount: 0 }, 13_000);

    // Sustained backlog across 3 consecutive polls (6000 ms continuous span) with retries & quarantine.
    collector.observeDbSample({ pending: 1, oldestPendingMs: 400, retryCount: 1, poisonCount: 0 }, 20_000);
    collector.observeDbSample({ pending: 1, oldestPendingMs: 3_400, retryCount: 2, poisonCount: 0 }, 23_000);
    collector.observeDbSample({ pending: 1, oldestPendingMs: 6_400, retryCount: 3, poisonCount: 1 }, 26_000);
    collector.observeDbSample({ pending: 0, oldestPendingMs: 0, retryCount: 3, poisonCount: 1 }, 29_000);

    // Private WS delivery latency explicitly separated from UI poll fallback.
    collector.recordPrivateWsLatency([18.4, 24.1, 31.0, 42.5, 95.2], {
      uiPollFallbackUsed: false,
      appHttpReadsDuringWindow: 0,
    });

    const summary = collector.summary();
    expect(summary.lock_failures).toBe(2);
    expect(summary.provider_failures).toEqual({
      total: 3,
      transport: 1,
      status: 1,
      authorization: 0,
      rejected: 1,
    });
    expect(summary.oldest_pending_ms).toEqual({ peak: 8_500, final: 0 });
    expect(summary.continuous_pending_ms).toEqual({ peak: 6_000, final: 0 });
    expect(summary.retry_count).toEqual({ peak: 3, final: 3 });
    expect(summary.poison_count).toEqual({ peak: 1, final: 1 });
    expect(summary.db_samples).toBe(6);
    expect(summary.private_ws_delivery_latency_ms).toEqual({
      transport: "private_websocket",
      uiPollFallbackUsed: false,
      appHttpReadsDuringWindow: 0,
      samples: 5,
      min: 18.4,
      p50: 31,
      p95: 95.2,
      p99: 95.2,
      max: 95.2,
    });
    expect(JSON.stringify(summary)).not.toContain(canary);
    clock += 1000;
    expect(clock).toBe(11_000);
  });

  it("models concurrent dispatch during provider delay: 55P03 increments lock_failures only, preserves strict event order and zero duplicate sends", async () => {
    const collector = createOutboxMetricsCollector();
    const warn = vi.spyOn(console, "warn").mockImplementation((...args) => {
      collector.observeLogLine(args.map(String).join(" "));
    });

    const rows = [
      { id: "e1", version: 1, dispatched: false, retryCount: 0, poison: false },
      { id: "e2", version: 2, dispatched: false, retryCount: 0, poison: false },
    ];
    let locked = false;
    const store: OutboxStore = {
      async withRoomLock<T>(_roomId: string, work: (outbox: LockedOutbox) => Promise<T>): Promise<T> {
        if (locked) {
          throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
        }
        locked = true;
        try {
          return await work({
            readyHead: async () => rows.find(r => !r.dispatched && !r.poison),
            markDispatched: async (id) => {
              const row = rows.find(r => r.id === id);
              if (row) row.dispatched = true;
            },
            recordFailure: async (id) => {
              const row = rows.find(r => r.id === id);
              if (row) row.retryCount++;
            },
          });
        } finally {
          locked = false;
        }
      },
    };

    const gate = Promise.withResolvers<void>();
    const sent: number[] = [];
    const publish = async (hint: { roomId: string; version: number }) => {
      expect(Object.keys(hint).sort()).toEqual(["roomId", "version"]);
      sent.push(hint.version);
      if (hint.version === 1) await gate.promise;
    };

    const inFlight = dispatchPendingEvents("room-alpha", store, publish);
    await Promise.resolve();
    // Contending request path hits 55P03 via notifyAfterCommit while v1 is delayed in provider HTTP.
    await notifyAfterCommit({
      dispatchRoomNotifications: async (roomId) => {
        await dispatchPendingEvents(roomId, store, publish);
      },
    }, "room-alpha");
    gate.resolve();
    await inFlight;

    expect(sent).toEqual([1, 2]);
    expect(rows.every(r => r.dispatched && r.retryCount === 0)).toBe(true);
    const summary = collector.summary();
    expect(summary.lock_failures).toBe(1);
    expect(summary.provider_failures.total).toBe(0);
    expect(dispatchFailureCategory({ code: "55P03" })).toBe("outbox_lock_timeout");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("handles provider timeout/503, worker restart, acknowledgement loss, consumer deduplication, and room isolation", async () => {
    vi.stubEnv("CINEMATCH_REALTIME_DIAGNOSTICS", "1");
    const collector = createOutboxMetricsCollector();
    vi.spyOn(console, "warn").mockImplementation((...args) => {
      collector.observeLogLine(args.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    type Row = { roomId: string; id: string; version: number; dispatched: boolean; retryCount: number; permRetries: number; poison: boolean };
    const rows: Row[] = [
      { roomId: "room-a", id: "a1", version: 1, dispatched: false, retryCount: 0, permRetries: 0, poison: false },
      { roomId: "room-a", id: "a2", version: 2, dispatched: false, retryCount: 0, permRetries: 0, poison: false },
      { roomId: "room-b", id: "b1", version: 1, dispatched: false, retryCount: 0, permRetries: 0, poison: false },
      { roomId: "room-b", id: "b2", version: 2, dispatched: false, retryCount: 0, permRetries: 0, poison: false },
    ];

    let injectAckLossOnA2 = true;
    const store: OutboxStore & { scanPendingRooms(): Promise<string[]> } = {
      async scanPendingRooms() {
        return [...new Set(rows.filter(r => !r.dispatched && !r.poison).map(r => r.roomId))];
      },
      async withRoomLock<T>(roomId: string, work: (outbox: LockedOutbox) => Promise<T>): Promise<T> {
        return work({
          readyHead: async () => rows.find(r => r.roomId === roomId && !r.dispatched && !r.poison),
          markDispatched: async (id) => {
            if (id === "a2" && injectAckLossOnA2) {
              injectAckLossOnA2 = false;
              throw new Error("ack lost after publish");
            }
            const row = rows.find(r => r.id === id);
            if (row) row.dispatched = true;
          },
          recordFailure: async (id, permanent) => {
            const row = rows.find(r => r.id === id);
            if (!row) return;
            row.retryCount++;
            if (permanent) {
              row.permRetries++;
              if (row.permRetries >= 3) row.poison = true;
            }
          },
        });
      },
    };

    // Consumer reconcilers isolated per room (cross-room hints never bleed into room-a).
    const acceptedA: number[] = [];
    const acceptedB: number[] = [];
    let latestVersionA = 0;
    let latestVersionB = 0;
    const reconcilerA = createRoomReconciler({
      loadSnapshot: async () => ({ stateVersion: latestVersionA }),
      onSnapshot: s => { acceptedA.push(s.stateVersion); },
    });
    const reconcilerB = createRoomReconciler({
      loadSnapshot: async () => ({ stateVersion: latestVersionB }),
      onSnapshot: s => { acceptedB.push(s.stateVersion); },
    });

    // Real publisher with simulated HTTP 503 on first room-a v1 call and permanent 413 on room-b v1.
    let roomA1FailedOnce = false;
    const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const publisher = createSupabasePublisher("https://exampleproject.supabase.co", "synthetic-key", async (_url, init) => {
      const hint = JSON.parse(String(init?.body)) as { roomId: string; version: number };
      if (hint.roomId === "room-a" && hint.version === 1 && !roomA1FailedOnce) {
        roomA1FailedOnce = true;
        return new Response(null, { status: 503 });
      }
      if (hint.roomId === "room-b" && hint.version === 1) {
        return new Response(null, { status: 413 });
      }
      return new Response(null, { status: 202 });
    });

    const deliveredAttemptsA: number[] = [];
    const publishWithFanout = async (hint: { roomId: string; version: number }) => {
      await publisher(hint);
      if (hint.roomId === "room-a") {
        deliveredAttemptsA.push(hint.version);
        latestVersionA = Math.max(latestVersionA, hint.version);
        await reconcilerA.notify(hint.version);
      } else if (hint.roomId === "room-b") {
        latestVersionB = Math.max(latestVersionB, hint.version);
        await reconcilerB.notify(hint.version);
      }
    };

    // 1. Provider 503 on room-a v1 -> retry scheduled; advance past 5 s cooldown -> a1 marks, a2 hits ack loss after publish.
    expect(await dispatchPendingEvents("room-a", store, publishWithFanout)).toBe(false);
    clock.mockReturnValue(16_000);
    await expect(dispatchPendingEvents("room-a", store, publishWithFanout)).rejects.toThrow("ack lost after publish");

    // 2. Worker 1 drains replayed a2 (at-least-once) and quarantines room-b v1 after 3x 413, unblocking room-b v2.
    const worker1 = startOutboxWorker({
      scan: () => store.scanPendingRooms(),
      dispatch: async (roomId) => {
        await dispatchPendingEvents(roomId, store, publishWithFanout);
      },
      intervalMs: 100,
    });
    const deadline = performance.now() + 3_000;
    while (rows.some(r => !r.dispatched && !r.poison) && performance.now() < deadline) {
      await new Promise(r => setTimeout(r, 25));
    }
    await worker1.stop();

    // 3. Worker restart: commit room-a v3 while stopped, start worker 2, verify autonomous ordered drain.
    rows.push({ roomId: "room-a", id: "a3", version: 3, dispatched: false, retryCount: 0, permRetries: 0, poison: false });
    const worker2 = startOutboxWorker({
      scan: () => store.scanPendingRooms(),
      dispatch: async (roomId) => {
        await dispatchPendingEvents(roomId, store, publishWithFanout);
      },
      intervalMs: 100,
    });
    const deadline2 = performance.now() + 3_000;
    while (!rows.find(r => r.id === "a3")?.dispatched && performance.now() < deadline2) {
      await new Promise(r => setTimeout(r, 25));
    }
    await worker2.stop();

    // Verify at-least-once replay on a2, strict monotonic deduplicated consumer state, poison isolation, and separate counters.
    expect(deliveredAttemptsA).toEqual([1, 2, 2, 3]);
    expect(acceptedA).toEqual([1, 2, 3]);
    expect(acceptedB).toEqual([2]);
    expect(rows.find(r => r.id === "b1")).toMatchObject({ poison: true, permRetries: 3, dispatched: false });
    expect(rows.find(r => r.id === "b2")).toMatchObject({ poison: false, dispatched: true });

    const summary = collector.summary();
    expect(summary.lock_failures).toBe(0);
    expect(summary.provider_failures.status).toBe(1);
    expect(summary.provider_failures.rejected).toBe(3);
    expect(summary.provider_failures.total).toBe(4);
    expect(new PermanentPublicationError("x")).toBeInstanceOf(PermanentPublicationError);
  });

  it("preserves Gate B spawn call-site invariants in two-instance-qualification.cjs", () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), "tests/local-supabase/two-instance-qualification.cjs"),
      "utf8",
    );
    const count = (pattern: RegExp) => (source.match(pattern) ?? []).length;
    expect(count(/=\s*spawnNextInstance\(/g)).toBe(3);
    expect(count(/=\s*spawnWorker\(/g)).toBe(5);
    expect(count(/(?<!function\s)crashAfterAuthorityCommit\(\{/g)).toBe(2);
    expect(count(/(?<![\w.])spawn\(/g)).toBe(3);
  });
});
