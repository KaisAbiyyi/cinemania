import { createRoomReconciler } from "./roomReconciler";

export interface RoomSnapshot {
  room: { stateVersion: number; [key: string]: unknown };
  [key: string]: unknown;
}

export type RealtimeStatus = "connecting" | "live" | "reconnecting" | "degraded" | "closed";

export type RealtimeFailureCode =
  | "TOKEN_REQUEST_FAILED"
  | "TOKEN_INVALID"
  | "UNAUTHORIZED"
  | "SUBSCRIBE_FAILED"
  | "SNAPSHOT_FAILED"
  | "SNAPSHOT_INVALID"
  | "SNAPSHOT_BEHIND";

/** `permanent` failures (the actor lost access or the room is gone) are never retried. */
export class RoomRealtimeError extends Error {
  readonly code: RealtimeFailureCode;
  readonly status?: number;
  readonly permanent: boolean;
  /** Server-requested pause (`Retry-After`), honoured by the retry schedules. */
  readonly retryAfterMs?: number;

  constructor(
    code: RealtimeFailureCode,
    message: string,
    details: { status?: number; permanent?: boolean; retryAfterMs?: number } = {}
  ) {
    super(message);
    this.name = "RoomRealtimeError";
    this.code = code;
    this.status = details.status;
    this.permanent = details.permanent ?? false;
    this.retryAfterMs = details.retryAfterMs;
  }
}

const PERMANENT_HTTP_STATUS = new Set([401, 403, 404, 410]);

export type WakeReason = "visible" | "online" | "focus";
export type VisibilityState = "visible" | "hidden";

/** Seam for the clock, timers, visibility and browser wake-up events so polling is deterministic in tests. */
export interface RealtimeEnvironment {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  random(): number;
  onWake(listener: (reason: WakeReason) => void): () => void;
  visibilityState?(): VisibilityState;
  onVisibilityChange?(listener: (state: VisibilityState) => void): () => void;
}

export interface RealtimeTuning {
  /** Adaptive polling interval when the browser tab is active/visible (ms). */
  visiblePollMs: number;
  /** Adaptive polling interval when the browser tab is hidden/backgrounded (ms). */
  hiddenPollMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  degradedAfterAttempts: number;
  /** Minimum gap between wake-triggered polls (focus/visibility/online can fire in bursts). */
  wakeMinIntervalMs: number;
  /** Upper bound for a snapshot request including its body; a hung request must not wedge polling. */
  fetchTimeoutMs: number;
}

export const DEFAULT_REALTIME_TUNING: RealtimeTuning = {
  visiblePollMs: 2000,
  hiddenPollMs: 8000,
  backoffBaseMs: 500,
  backoffMaxMs: 10000,
  degradedAfterAttempts: 3,
  wakeMinIntervalMs: 1000,
  fetchTimeoutMs: 15000,
};

export interface RoomRealtimeHandle {
  (): Promise<void>;
  /** Forces an authoritative snapshot read; resolves after delivery (or rejects on failure). */
  resync(): Promise<void>;
  /** Triggers an immediate non-throwing poll (e.g., right after a local mutation succeeds). */
  pollNow(): Promise<void>;
  /** Offers an already-authoritative snapshot (for example a mutation response). */
  accept(snapshot: RoomSnapshot): boolean;
  status(): RealtimeStatus;
}

function readBrowserVisibility(): VisibilityState {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return "hidden";
  }
  return "visible";
}

function defaultEnvironment(): RealtimeEnvironment {
  return {
    now: () => Date.now(),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    random: () => Math.random(),
    visibilityState: readBrowserVisibility,
    onVisibilityChange(listener) {
      if (typeof document === "undefined") return () => {};
      const onChange = () => listener(readBrowserVisibility());
      document.addEventListener("visibilitychange", onChange);
      return () => document.removeEventListener("visibilitychange", onChange);
    },
    onWake(listener) {
      const disposers: Array<() => void> = [];
      if (typeof document !== "undefined") {
        const onVisibility = () => {
          if (document.visibilityState === "visible") listener("visible");
        };
        document.addEventListener("visibilitychange", onVisibility);
        disposers.push(() => document.removeEventListener("visibilitychange", onVisibility));
      }
      if (typeof window !== "undefined") {
        const onOnline = () => listener("online");
        const onFocus = () => listener("focus");
        const onPageShow = () => listener("visible");
        window.addEventListener("online", onOnline);
        window.addEventListener("focus", onFocus);
        window.addEventListener("pageshow", onPageShow);
        disposers.push(() => window.removeEventListener("online", onOnline));
        disposers.push(() => window.removeEventListener("focus", onFocus));
        disposers.push(() => window.removeEventListener("pageshow", onPageShow));
      }
      return () => disposers.forEach((dispose) => dispose());
    },
  };
}

/** Longest server-requested pause the client will honour. */
const MAX_RETRY_AFTER_MS = 60000;

function readRetryAfterMs(header: string | null): number | undefined {
  const ms = Number(header) * 1000;
  return ms > 0 ? Math.min(MAX_RETRY_AFTER_MS, ms) : undefined;
}

/**
 * HTTP adaptive polling transport for CineMatch rooms (GH-120).
 *
 * Sync contract:
 * - Polls authoritative `GET /api/rooms/${roomId}` (`credentials: "same-origin"`, `cache: "no-store"`)
 *   and feeds snapshots through `createRoomReconciler` so versions advance monotonically.
 * - Adapts cadence automatically: 2000 ms while tab is visible, 8000 ms while hidden.
 * - Immediately wakes and polls when visibility returns, network comes online, window focuses,
 *   or a caller invokes `pollNow()` / `resync()` after a local mutation.
 * - Stops permanently on terminal HTTP statuses (401, 403, 404, 410), clearing all timers and listeners.
 */
export async function startRoomRealtime(options: {
  roomId: string;
  onSnapshot: (snapshot: RoomSnapshot) => void;
  onError?: (error: Error) => void;
  onStatus?: (status: RealtimeStatus) => void;
  fetcher?: typeof fetch;
  environment?: RealtimeEnvironment;
  tuning?: Partial<RealtimeTuning>;
  /** Opt-in presence keepalive interval in ms (0 disables automatic heartbeats). */
  presenceHeartbeatMs?: number;
  /** Opt-in best-effort disconnect presence notification on clean shutdown / unload. */
  sendPresenceOnDisconnect?: boolean;
}): Promise<RoomRealtimeHandle> {
  const get = options.fetcher ?? fetch;
  const env = options.environment ?? defaultEnvironment();
  const tuning: RealtimeTuning = { ...DEFAULT_REALTIME_TUNING, ...options.tuning };
  const base = "/api/rooms/" + encodeURIComponent(options.roomId);

  let closed = false;
  let terminal = false;
  let status: RealtimeStatus = "connecting";
  let syncFailures = 0;
  let lastWake = -Infinity;
  let lastPresence = env.now();
  let pollTimer: unknown = null;
  let polling = false;
  let disposeWake: (() => void) | null = null;
  let disposeVisibility: (() => void) | null = null;
  let pauseUntil = 0;
  const sleepers = new Map<() => void, boolean>();

  const isHidden = (): boolean =>
    env.visibilityState ? env.visibilityState() === "hidden" : readBrowserVisibility() === "hidden";

  const currentPollIntervalMs = (): number =>
    isHidden() ? tuning.hiddenPollMs : tuning.visiblePollMs;

  const report = (error: unknown) => {
    try {
      options.onError?.(error instanceof Error ? error : new Error("Room synchronization failed"));
    } catch {
      /* consumer errors must not break polling */
    }
  };

  const setStatus = (next: RealtimeStatus) => {
    if (status === next || (terminal && next !== "closed")) return;
    status = next;
    try {
      options.onStatus?.(next);
    } catch {
      /* consumer errors must not break polling */
    }
  };

  const isPermanent = (error: unknown) => error instanceof RoomRealtimeError && error.permanent;

  const backoff = (attempt: number) => {
    const ceiling = Math.min(tuning.backoffMaxMs, tuning.backoffBaseMs * 2 ** Math.max(0, attempt - 1));
    return Math.round(ceiling * (0.5 + env.random() / 2));
  };

  const sleep = (ms: number, interruptible = true) =>
    new Promise<void>((resolve) => {
      const wake = () => {
        env.clearTimeout(timer);
        sleepers.delete(wake);
        resolve();
      };
      const timer = env.setTimeout(wake, ms);
      sleepers.set(wake, interruptible);
    });

  const wakeSleepers = (shutdownNow = false) => {
    for (const [wake, interruptible] of sleepers) {
      if (shutdownNow || interruptible) wake();
    }
  };

  // Browser wake events can hurry local backoff, but cannot waive a server Retry-After pause.
  let snapshotPausePromise: Promise<void> | undefined;
  function startSnapshotPause(ms: number | undefined) {
    if (!ms || closed || terminal) return;
    pauseUntil = Math.max(pauseUntil, env.now() + ms);
    snapshotPausePromise = sleep(ms, false).finally(() => {
      snapshotPausePromise = undefined;
    });
  }

  /** Runs a request with a hard deadline (also aborting the underlying fetch where supported). */
  async function withTimeout<T>(run: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    let timer: unknown;
    const deadline = new Promise<never>((_, reject) => {
      timer = env.setTimeout(() => {
        controller?.abort();
        reject(new Error("request timed out"));
      }, tuning.fetchTimeoutMs);
    });
    const work = run(controller?.signal);
    work.catch(() => undefined); // a late failure after the deadline must not become an unhandled rejection
    try {
      return await Promise.race([work, deadline]);
    } finally {
      env.clearTimeout(timer);
    }
  }

  const reconciler = createRoomReconciler<{ stateVersion: number; snapshot: RoomSnapshot }>({
    loadSnapshot: async () => {
      let result: { status: number; ok: boolean; retryAfter: string | null; snapshot: RoomSnapshot | null };
      try {
        if (snapshotPausePromise) await snapshotPausePromise;
        if (closed || terminal) {
          throw new RoomRealtimeError("SNAPSHOT_FAILED", "Room polling client was closed");
        }
        result = await withTimeout(async (signal) => {
          const response = await get(base, {
            credentials: "same-origin",
            cache: "no-store",
            ...(signal ? { signal } : {}),
          });
          let snapshot: RoomSnapshot | null = null;
          if (response.ok) {
            try {
              snapshot = (await response.json()) as RoomSnapshot;
            } catch {
              snapshot = null;
            }
          }
          return {
            status: response.status,
            ok: response.ok,
            retryAfter: response.headers?.get("retry-after") ?? null,
            snapshot,
          };
        });
      } catch (error) {
        if (error instanceof RoomRealtimeError) throw error;
        throw new RoomRealtimeError("SNAPSHOT_FAILED", "Room snapshot request failed");
      }

      if (!result.ok) {
        const permanent = PERMANENT_HTTP_STATUS.has(result.status);
        const retryAfterMs = permanent ? undefined : readRetryAfterMs(result.retryAfter);
        startSnapshotPause(retryAfterMs);
        const code: RealtimeFailureCode =
          result.status === 401 || result.status === 403 ? "UNAUTHORIZED" : "SNAPSHOT_FAILED";
        throw new RoomRealtimeError(code, `Room snapshot refused (${result.status})`, {
          status: result.status,
          permanent,
          retryAfterMs,
        });
      }

      const snapshot = result.snapshot;
      if (!snapshot) {
        throw new RoomRealtimeError("SNAPSHOT_INVALID", "Room snapshot was not valid JSON");
      }
      if (typeof snapshot.room !== "object" || snapshot.room === null) {
        throw new RoomRealtimeError("SNAPSHOT_INVALID", "Room snapshot has no room");
      }
      return { stateVersion: snapshot.room.stateVersion, snapshot };
    },
    onSnapshot: ({ snapshot }) => {
      if (!closed && !terminal) options.onSnapshot(snapshot);
    },
  });

  function clearPollTimer() {
    if (pollTimer !== null) {
      env.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function stopBackground() {
    clearPollTimer();
    disposeWake?.();
    disposeWake = null;
    disposeVisibility?.();
    disposeVisibility = null;
    wakeSleepers(true);
  }

  function terminate(error: unknown) {
    if (terminal || closed) return;
    terminal = true;
    report(error);
    stopBackground();
    setStatus("closed");
  }

  function scheduleNextPoll(delayMs?: number) {
    if (closed || terminal) return;
    clearPollTimer();
    const pauseRemaining = Math.max(0, pauseUntil - env.now());
    const effectiveDelay = Math.max(delayMs ?? currentPollIntervalMs(), pauseRemaining);
    pollTimer = env.setTimeout(() => {
      pollTimer = null;
      void pollOnce();
    }, effectiveDelay);
  }

  async function maybeSendPresenceHeartbeat() {
    if (closed || terminal) return;
    if (!options.presenceHeartbeatMs || options.presenceHeartbeatMs <= 0) return;
    const now = env.now();
    if (now < lastPresence) lastPresence = now;
    if (now - lastPresence >= options.presenceHeartbeatMs) {
      lastPresence = now;
      await sendPresence(true);
    }
  }

  async function pollOnce(): Promise<void> {
    if (closed || terminal) return;
    if (polling) return;
    polling = true;
    clearPollTimer();
    try {
      await reconciler.connected();
      if (closed || terminal) return;
      syncFailures = 0;
      setStatus("live");
      void maybeSendPresenceHeartbeat();
      scheduleNextPoll(currentPollIntervalMs());
    } catch (error) {
      if (closed || terminal) return;
      if (isPermanent(error)) {
        terminate(error);
        return;
      }
      syncFailures++;
      report(error);
      setStatus(syncFailures >= tuning.degradedAfterAttempts ? "degraded" : "reconnecting");
      const retryAfterMs = error instanceof RoomRealtimeError ? error.retryAfterMs ?? 0 : 0;
      const delay = Math.max(backoff(syncFailures), retryAfterMs);
      scheduleNextPoll(delay);
    } finally {
      polling = false;
    }
  }

  function handleWake(reason: WakeReason) {
    if (closed || terminal) return;
    const now = env.now();
    if (now >= lastWake && now - lastWake < tuning.wakeMinIntervalMs) {
      wakeSleepers();
      return;
    }
    lastWake = now;
    wakeSleepers();
    if (reason === "visible" || reason === "online" || reason === "focus") {
      clearPollTimer();
      void pollOnce();
    }
  }

  function handleVisibilityChange(nextState: VisibilityState) {
    if (closed || terminal) return;
    if (nextState === "visible") {
      handleWake("visible");
    } else if (!polling && syncFailures === 0) {
      // Tab moved to background: immediately adapt the scheduled timer to hiddenPollMs (8000 ms).
      scheduleNextPoll(tuning.hiddenPollMs);
    }
  }

  async function sendPresence(connected: boolean): Promise<void> {
    if (terminal) return;
    try {
      const response = await get(`${base}/presence`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connected }),
        keepalive: !connected,
      });
      if (response && PERMANENT_HTTP_STATUS.has(response.status)) {
        terminate(
          new RoomRealtimeError("UNAUTHORIZED", `Presence rejected (${response.status}).`, {
            status: response.status,
            permanent: true,
          })
        );
      }
    } catch {
      // Best-effort heartbeat / disconnect signal; authoritative timeout remains server-side.
    }
  }

  async function shutdown() {
    const shouldReportDisconnect = options.sendPresenceOnDisconnect && !closed && !terminal;
    closed = true;
    stopBackground();
    setStatus("closed");
    if (shouldReportDisconnect) {
      await sendPresence(false);
    }
  }

  setStatus("connecting");
  try {
    await reconciler.connected();
    setStatus("live");
  } catch (error) {
    await shutdown();
    throw error;
  }

  disposeWake = env.onWake((reason) => {
    handleWake(reason);
  });
  if (env.onVisibilityChange) {
    disposeVisibility = env.onVisibilityChange((nextState) => {
      handleVisibilityChange(nextState);
    });
  }
  scheduleNextPoll(currentPollIntervalMs());

  const handle: RoomRealtimeHandle = Object.assign(() => shutdown(), {
    resync: async () => {
      if (closed || terminal) {
        throw new RoomRealtimeError("SNAPSHOT_FAILED", "Room polling client is closed", { permanent: true });
      }
      try {
        await reconciler.connected();
        if (!closed && !terminal) {
          syncFailures = 0;
          setStatus("live");
          scheduleNextPoll(currentPollIntervalMs());
        }
      } catch (error) {
        if (!closed && !terminal && isPermanent(error)) {
          terminate(error);
        }
        throw error;
      }
    },
    pollNow: async () => {
      if (closed || terminal) return;
      clearPollTimer();
      await pollOnce();
    },
    accept: (snapshot: RoomSnapshot) =>
      reconciler.accept({ stateVersion: snapshot.room.stateVersion, snapshot }),
    status: () => status,
  });

  return handle;
}
