// CINE-028 operational entry point for room lifecycle cleanup.
// A separately scheduled process (cron / supervised loop); never imported into the Next.js
// request runtime. It reuses the merged RoomExpiryWorker and the PostgreSQL repository, whose
// TOCTOU fencing (state_version + FOR UPDATE / SKIP LOCKED) and the migration 004
// enforce_room_retention() trigger stay the only authority over what may be expired or deleted.
//
//   npm run rooms:sweep                       # one sweep, then exit (cron friendly)
//   npm run rooms:sweep -- --dry-run          # read-only counts, no writes
//   npm run rooms:sweep -- --loop-ms 60000    # supervised loop, SIGTERM/SIGINT safe
//
// Logs carry counts and timings only: no room IDs, codes, display names, cookies or SQL.
import type { Pool } from "pg";
import { RoomExpiryWorker } from "../src/lib/server/room/expiryWorker";
import {
  getRoomAuthorityStore,
  getRoomRateLimitPool,
  PostgresRoomAuthorityStore,
  resolvePostgresPoolConfig,
} from "../src/lib/server/room/roomStore";

const MIN_LOOP_MS = 10_000;
const MAX_RETENTION_SECONDS = 30 * 24 * 3600;

export interface SweepCliOptions {
  dryRun: boolean;
  loopMs: number | null;
  retentionSeconds: number | undefined;
}

// Strict decimal integer: rejects "", whitespace, signs, exponents and hex, which Number()
// would otherwise coerce (Number("") === 0), so a malformed flag fails closed.
function parseDecimalInteger(raw: string | undefined): number {
  return typeof raw === "string" && /^\d{1,10}$/.test(raw) ? Number(raw) : Number.NaN;
}

export function parseSweepArgs(argv: readonly string[]): SweepCliOptions {
  const options: SweepCliOptions = { dryRun: false, loopMs: null, retentionSeconds: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--loop-ms") {
      const value = parseDecimalInteger(argv[++i]);
      if (!Number.isInteger(value) || value < MIN_LOOP_MS) throw new Error(`--loop-ms must be an integer >= ${MIN_LOOP_MS}`);
      options.loopMs = value;
    } else if (arg === "--retention-seconds") {
      const value = parseDecimalInteger(argv[++i]);
      if (!Number.isInteger(value) || value < 0 || value > MAX_RETENTION_SECONDS) {
        throw new Error(`--retention-seconds must be an integer from 0 to ${MAX_RETENTION_SECONDS}`);
      }
      options.retentionSeconds = value;
    } else {
      throw new Error(`Unsupported option: ${arg}`);
    }
  }
  if (options.dryRun && options.loopMs !== null) throw new Error("--dry-run cannot be combined with --loop-ms");
  return options;
}

function log(tag: string, record: Record<string, number | string | boolean>) {
  console.log(`[CINEMATCH_ROOM_SWEEP] ${tag} ${JSON.stringify(record)}`);
}

// Unqualified `rooms` on purpose: getRoomAuthorityStore() builds PostgresRoomAuthorityStore without
// a schema option, so the sweep's writes resolve through this same pool's search_path. Qualifying
// the dry-run with CINEMATCH_OUTBOX_SCHEMA (read only by scripts/realtime-worker.ts) could make
// the dry-run count a different table than the one the real sweep acts on.
async function dryRun(pool: Pool, retentionSeconds: number) {
  const res = await pool.query<{ expirable: string; purgeable: string; live: string }>(
    `SELECT
       count(*) FILTER (WHERE status <> 'EXPIRED' AND expires_at <= NOW()
         AND last_activity_at + make_interval(secs => inactivity_ttl_seconds) <= NOW()) AS expirable,
       count(*) FILTER (WHERE status = 'EXPIRED' AND expires_at <= NOW() - make_interval(secs => $1::integer)) AS purgeable,
       count(*) FILTER (WHERE status <> 'EXPIRED') AS live
     FROM rooms`,
    [retentionSeconds],
  );
  const row = res.rows[0];
  log("dry_run", { expirable: Number(row.expirable), purgeable: Number(row.purgeable), live: Number(row.live) });
}

async function sweepOnce(store: PostgresRoomAuthorityStore, options: SweepCliOptions) {
  const started = performance.now();
  const result = await new RoomExpiryWorker().runLifecycleSweep(store, {
    ...(options.retentionSeconds !== undefined ? { retentionGraceSeconds: options.retentionSeconds } : {}),
  });
  log("sweep", {
    graceChanged: result.grace.processedCount,
    hostTransferred: result.grace.hostTransferredRoomIds.length,
    roundsCancelled: result.grace.cancelledRoundRoomIds.length,
    expired: result.cleanup.expiredCount,
    purged: result.cleanup.purgedCount,
    ms: Math.round(performance.now() - started),
  });
  return result;
}

export interface SweepLoop {
  /** Resolves once the loop has exited (after the in-flight sweep, if any, finishes). */
  done: Promise<void>;
  /** Idempotent. Cancels the pending sleep immediately; an in-flight sweep is allowed to finish. */
  stop: () => void;
}

/**
 * Supervised sweep loop. The sleep timer is deliberately ref'd: it is what keeps the process
 * alive between ticks once the pg pool's idle clients close. stop() clears it, and the loop
 * re-checks `stopping` after every sweep so a signal that arrives mid-sweep never waits out
 * a full interval.
 */
export function startSweepLoop(sweep: () => Promise<void>, loopMs: number): SweepLoop {
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  const stop = () => {
    stopping = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    wake?.();
    wake = undefined;
  };
  const done = (async () => {
    while (!stopping) {
      await sweep();
      if (stopping) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(() => {
          timer = undefined;
          wake = undefined;
          resolve();
        }, loopMs);
      });
    }
  })();
  return { done, stop };
}

function safeErrorLabel(error: unknown): string {
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9]*$/.test(error.name) ? error.name : "UnknownError";
  const rawCode = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
  const code = typeof rawCode === "string" && /^[A-Z0-9_]{2,32}$/.test(rawCode) ? rawCode : undefined;
  return code ? `${name}:${code}` : name;
}

export async function main(argv: readonly string[] = process.argv.slice(2)) {
  const options = parseSweepArgs(argv);
  // Fail closed: lifecycle cleanup is only meaningful against the shared PostgreSQL authority.
  if (!resolvePostgresPoolConfig()) throw new Error("PostgreSQL is required; no SQLite fallback for room lifecycle sweep");
  const store = getRoomAuthorityStore();
  if (!(store instanceof PostgresRoomAuthorityStore)) throw new Error("PostgreSQL room authority store expected");
  const pool = getRoomRateLimitPool(store);
  if (!pool) throw new Error("PostgreSQL pool unavailable");
  try {
    if (options.dryRun) {
      await dryRun(pool, options.retentionSeconds ?? 0);
      return;
    }
    if (options.loopMs === null) {
      await sweepOnce(store, options);
      return;
    }
    const loop = startSweepLoop(async () => {
      try {
        await sweepOnce(store, options);
      } catch (error) {
        // A failed sweep leaves rows untouched (transactional); the next tick retries.
        log("sweep_failed", { error: safeErrorLabel(error) });
      }
    }, options.loopMs);
    process.once("SIGTERM", loop.stop);
    process.once("SIGINT", loop.stop);
    log("ready", { loopMs: options.loopMs });
    try {
      await loop.done;
    } finally {
      process.removeListener("SIGTERM", loop.stop);
      process.removeListener("SIGINT", loop.stop);
    }
    log("stopped", { ok: true });
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && /room-lifecycle-sweep\.ts$/.test(process.argv[1])) {
  main().catch((error: unknown) => {
    console.error("[CINEMATCH_ROOM_SWEEP] failed", safeErrorLabel(error));
    process.exitCode = 1;
  });
}
