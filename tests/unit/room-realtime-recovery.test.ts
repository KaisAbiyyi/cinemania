// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REALTIME_TUNING,
  RoomRealtimeError,
  startRoomRealtime,
  type RealtimeEnvironment,
  type RealtimeStatus,
  type VisibilityState,
  type WakeReason,
} from "@/lib/realtime/roomRealtime";

const ROOM = "11111111-1111-4111-8111-111111111111";
const START = 1_800_000_000_000;

async function flush(times = 40) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

class FakeClock implements RealtimeEnvironment {
  current = START;
  visibility: VisibilityState = "visible";
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private wakeListeners = new Set<(reason: WakeReason) => void>();
  private visibilityListeners = new Set<(state: VisibilityState) => void>();

  now = () => this.current;
  random = () => 0.5; // deterministic: jitter factor 0.75
  visibilityState = () => this.visibility;
  setTimeout = (fn: () => void, ms: number) => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.current + ms, fn });
    return id;
  };
  clearTimeout = (handle: unknown) => {
    this.timers.delete(handle as number);
  };
  onWake = (listener: (reason: WakeReason) => void) => {
    this.wakeListeners.add(listener);
    return () => {
      this.wakeListeners.delete(listener);
    };
  };
  onVisibilityChange = (listener: (state: VisibilityState) => void) => {
    this.visibilityListeners.add(listener);
    return () => {
      this.visibilityListeners.delete(listener);
    };
  };

  get pendingTimers() {
    return this.timers.size;
  }
  get wakeSubscribers() {
    return this.wakeListeners.size;
  }
  get visibilitySubscribers() {
    return this.visibilityListeners.size;
  }

  wake(reason: WakeReason) {
    for (const listener of [...this.wakeListeners]) listener(reason);
  }

  setVisibility(next: VisibilityState) {
    this.visibility = next;
    for (const listener of [...this.visibilityListeners]) listener(next);
  }

  /** Runs timers in order up to the target time, flushing promise work between them. */
  async advance(ms: number) {
    const target = this.current + ms;
    for (;;) {
      await flush();
      const due = [...this.timers.entries()]
        .filter(([, t]) => t.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.current = Math.max(this.current, due[1].at);
      due[1].fn();
    }
    this.current = target;
    await flush();
  }
}

interface Rig {
  clock: FakeClock;
  server: {
    version: number;
    snapshotFailures: number;
    snapshotStatus: number;
    snapshotRetryAfter: number;
    presenceStatus: number;
  };
  delivered: number[];
  errors: RoomRealtimeError[];
  statuses: RealtimeStatus[];
  fetcher: typeof fetch;
  snapshotRequests: () => number;
  presenceRequests: () => number;
  urls: string[];
}

function makeRig(): Rig {
  const clock = new FakeClock();
  const server = {
    version: 1,
    snapshotFailures: 0,
    snapshotStatus: 200,
    snapshotRetryAfter: 0,
    presenceStatus: 200,
  };
  let snapshots = 0;
  let presences = 0;
  const urls: string[] = [];

  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    if (url.endsWith("/presence")) {
      presences++;
      return new Response(JSON.stringify({ updated: server.presenceStatus === 200 }), {
        status: server.presenceStatus,
      });
    }
    expect(init?.credentials).toBe("same-origin");
    expect(init?.cache).toBe("no-store");
    snapshots++;
    if (server.snapshotFailures > 0) {
      server.snapshotFailures--;
      throw new TypeError("network down");
    }
    if (server.snapshotStatus !== 200) {
      return new Response("{}", {
        status: server.snapshotStatus,
        headers: server.snapshotRetryAfter ? { "retry-after": String(server.snapshotRetryAfter) } : {},
      });
    }
    return new Response(JSON.stringify({ room: { stateVersion: server.version }, viewer: {} }), {
      status: 200,
    });
  }) as typeof fetch;

  return {
    clock,
    server,
    delivered: [],
    errors: [],
    statuses: [],
    fetcher,
    snapshotRequests: () => snapshots,
    presenceRequests: () => presences,
    urls,
  };
}

async function start(rig: Rig, extra: Partial<Parameters<typeof startRoomRealtime>[0]> = {}) {
  return startRoomRealtime({
    roomId: ROOM,
    fetcher: rig.fetcher,
    environment: rig.clock,
    onSnapshot: (snapshot) => rig.delivered.push(snapshot.room.stateVersion),
    onError: (error) => rig.errors.push(error as RoomRealtimeError),
    onStatus: (status) => rig.statuses.push(status),
    ...extra,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GH-120 HTTP adaptive polling & recovery", () => {
  it("uses 2000 ms interval when visible and backs off to 8000 ms when hidden", async () => {
    expect(DEFAULT_REALTIME_TUNING.visiblePollMs).toBe(2000);
    expect(DEFAULT_REALTIME_TUNING.hiddenPollMs).toBe(8000);

    const rig = makeRig();
    const handle = await start(rig);
    expect(rig.delivered).toEqual([1]);
    expect(rig.snapshotRequests()).toBe(1);
    expect(rig.statuses).toEqual(["live"]);

    // Visible tab polls every 2000 ms.
    rig.server.version = 2;
    await rig.clock.advance(1999);
    expect(rig.snapshotRequests()).toBe(1);
    await rig.clock.advance(1);
    expect(rig.snapshotRequests()).toBe(2);
    expect(rig.delivered).toEqual([1, 2]);

    // Switching to hidden immediately adapts cadence to 8000 ms.
    rig.clock.setVisibility("hidden");
    rig.server.version = 3;
    await rig.clock.advance(7999);
    expect(rig.snapshotRequests()).toBe(2);
    await rig.clock.advance(1);
    expect(rig.snapshotRequests()).toBe(3);
    expect(rig.delivered).toEqual([1, 2, 3]);

    // Returning to visible triggers an immediate poll and restores 2000 ms cadence.
    rig.server.version = 4;
    rig.clock.setVisibility("visible");
    await rig.clock.advance(0);
    expect(rig.snapshotRequests()).toBe(4);
    expect(rig.delivered).toEqual([1, 2, 3, 4]);

    rig.server.version = 5;
    await rig.clock.advance(2000);
    expect(rig.snapshotRequests()).toBe(5);
    expect(rig.delivered).toEqual([1, 2, 3, 4, 5]);
    expect(rig.urls.some((u) => u.includes("realtime-token"))).toBe(false);

    await handle();
  });

  it("wakes immediately on pollNow(), online, and focus while coalescing wake bursts", async () => {
    const rig = makeRig();
    const handle = await start(rig);
    expect(rig.snapshotRequests()).toBe(1);

    // Local mutation completion calls pollNow() for instant refresh without waiting 2000 ms.
    rig.server.version = 2;
    await handle.pollNow();
    expect(rig.delivered).toEqual([1, 2]);
    expect(rig.snapshotRequests()).toBe(2);

    // Coalesce burst of wake events within wakeMinIntervalMs (1000 ms).
    await rig.clock.advance(1000);
    const before = rig.snapshotRequests();
    rig.server.version = 3;
    for (const reason of ["focus", "visible", "online", "visible", "focus"] as const) {
      rig.clock.wake(reason);
    }
    await rig.clock.advance(0);
    expect(rig.snapshotRequests() - before).toBe(1);
    expect(rig.delivered).toEqual([1, 2, 3]);

    await rig.clock.advance(1000);
    rig.server.version = 4;
    rig.clock.wake("online");
    await rig.clock.advance(0);
    expect(rig.snapshotRequests() - before).toBe(2);
    expect(rig.delivered).toEqual([1, 2, 3, 4]);

    await handle();
  });

  it("backs off through transient network failures, marks degraded, then returns to live without duplicates", async () => {
    const rig = makeRig();
    const handle = await start(rig);
    rig.server.snapshotFailures = 3;
    rig.server.version = 2;

    await rig.clock.advance(2000); // attempt 1 fails -> reconnecting (~375 ms backoff)
    expect(handle.status()).toBe("reconnecting");
    await rig.clock.advance(400); // attempt 2 fails -> reconnecting (~750 ms backoff)
    expect(handle.status()).toBe("reconnecting");
    await rig.clock.advance(800); // attempt 3 fails -> degraded (~1500 ms backoff)
    expect(handle.status()).toBe("degraded");
    await rig.clock.advance(1600); // attempt 4 succeeds -> live
    expect(handle.status()).toBe("live");
    expect(rig.delivered).toEqual([1, 2]);
    expect(rig.errors.filter((e) => e.code === "SNAPSHOT_FAILED").length).toBe(3);

    // Subsequent poll with unchanged version never re-delivers stateVersion 2.
    await rig.clock.advance(2000);
    expect(rig.delivered).toEqual([1, 2]);
    await handle();
  });

  it.each([401, 403, 404, 410])(
    "stops polling permanently on terminal HTTP %i mid-session and cleans up all timers/listeners",
    async (terminalStatus) => {
      const rig = makeRig();
      const handle = await start(rig);
      rig.server.snapshotStatus = terminalStatus;

      await rig.clock.advance(2000);
      const countAtStop = rig.snapshotRequests();
      expect(handle.status()).toBe("closed");
      expect(rig.errors.at(-1)).toMatchObject({
        permanent: true,
        status: terminalStatus,
      });
      expect(rig.clock.pendingTimers).toBe(0);
      expect(rig.clock.wakeSubscribers).toBe(0);
      expect(rig.clock.visibilitySubscribers).toBe(0);

      // Advancing time or firing wakes/pollNow must never issue another poll.
      rig.clock.wake("visible");
      await handle.pollNow();
      await rig.clock.advance(60000);
      expect(rig.snapshotRequests()).toBe(countAtStop);
      await handle();
    }
  );

  it.each([401, 403, 404, 410])(
    "rejects initial start cleanly on terminal HTTP %i without leaking timers or listeners",
    async (terminalStatus) => {
      const rig = makeRig();
      rig.server.snapshotStatus = terminalStatus;
      await expect(start(rig)).rejects.toMatchObject({
        permanent: true,
        status: terminalStatus,
      });
      expect(rig.clock.pendingTimers).toBe(0);
      expect(rig.clock.wakeSubscribers).toBe(0);
      expect(rig.clock.visibilitySubscribers).toBe(0);
    }
  );

  it("honours server Retry-After pauses even across browser wake events", async () => {
    const rig = makeRig();
    const handle = await start(rig);
    rig.server.snapshotStatus = 503;
    rig.server.snapshotRetryAfter = 5;

    await expect(handle.resync()).rejects.toMatchObject({ status: 503, retryAfterMs: 5000 });
    const countAfter503 = rig.snapshotRequests();

    rig.clock.wake("focus");
    await rig.clock.advance(4999);
    expect(rig.snapshotRequests()).toBe(countAfter503);

    rig.server.snapshotStatus = 200;
    rig.server.version = 3;
    await rig.clock.advance(2);
    expect(rig.snapshotRequests()).toBeGreaterThan(countAfter503);
    expect(rig.delivered).toEqual([1, 3]);
    await handle();
  });

  it("times out a hung snapshot request cleanly without unhandled rejections and recovers", async () => {
    const rig = makeRig();
    const real = rig.fetcher;
    let hung = false;
    let rejectLate!: (e: Error) => void;
    const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (hung) {
        return new Promise<Response>((_, reject) => {
          rejectLate = reject;
        });
      }
      return real(input, init);
    }) as typeof fetch;

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const handle = await start(rig, { fetcher: wrapped });
      hung = true;
      const stuck = handle.resync().catch((e) => e);
      await rig.clock.advance(16000);
      expect(await stuck).toMatchObject({ code: "SNAPSHOT_FAILED" });
      hung = false;
      rejectLate(new Error("late socket reset"));
      await rig.clock.advance(0);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);

      rig.server.version = 5;
      await rig.clock.advance(3000);
      expect(rig.delivered.at(-1)).toBe(5);
      await handle();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("accepts a mutation response snapshot monotonically and ignores older or duplicate versions", async () => {
    const rig = makeRig();
    const handle = await start(rig);
    expect(handle.accept({ room: { stateVersion: 3 }, viewer: {} })).toBe(true);
    expect(handle.accept({ room: { stateVersion: 3 }, viewer: {} })).toBe(false);
    expect(handle.accept({ room: { stateVersion: 2 }, viewer: {} })).toBe(false);
    rig.server.version = 3;
    await rig.clock.advance(2000);
    expect(rig.delivered).toEqual([1, 3]);
    await handle();
  });

  it("does not swallow wake-ups after a backwards wall-clock step", async () => {
    const rig = makeRig();
    const handle = await start(rig);
    await rig.clock.advance(1000);
    rig.server.version = 4;
    rig.clock.wake("visible");
    await rig.clock.advance(0);
    expect(rig.delivered).toEqual([1, 4]);

    rig.clock.current -= 60_000; // NTP correction backwards
    rig.server.version = 6;
    rig.clock.wake("online");
    await rig.clock.advance(0);
    expect(rig.delivered).toEqual([1, 4, 6]);
    await handle();
  });

  it("sends optional presence heartbeats and stops permanently if presence returns 403", async () => {
    const rig = makeRig();
    const handle = await start(rig, { presenceHeartbeatMs: 6000, sendPresenceOnDisconnect: true });
    await rig.clock.advance(6000);
    expect(rig.presenceRequests()).toBe(1);

    rig.server.presenceStatus = 403;
    await rig.clock.advance(6000);
    expect(handle.status()).toBe("closed");
    expect(rig.clock.pendingTimers).toBe(0);
    await handle();
  });

  it("cleans up all timers and listeners on shutdown and sends optional disconnect presence", async () => {
    const rig = makeRig();
    const handle = await start(rig, { sendPresenceOnDisconnect: true });
    expect(rig.clock.wakeSubscribers).toBe(1);
    expect(rig.clock.visibilitySubscribers).toBe(1);
    expect(rig.clock.pendingTimers).toBe(1);

    await handle();
    expect(handle.status()).toBe("closed");
    expect(rig.clock.pendingTimers).toBe(0);
    expect(rig.clock.wakeSubscribers).toBe(0);
    expect(rig.clock.visibilitySubscribers).toBe(0);
    expect(rig.presenceRequests()).toBe(1);
  });
});
