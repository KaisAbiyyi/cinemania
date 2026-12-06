import type { Pool } from "pg";
import { assertValidPgSchema } from "@/lib/server/room/postgresRoomRepository";
import type { ClaimResult, LeasedOutboxStore, LockedOutbox, OutboxStore, PendingEvent } from "./dispatch";

// Short claim lease written into existing `retry_not_before` (migration 006, zero new schema).
// Covers max 2-try transport timeout (<= 3 s) while guaranteeing bounded crash recovery (<= 5 s)
// and keeping outbound HTTP publish completely outside PostgreSQL transactions and advisory locks.
export const DEFAULT_CLAIM_LEASE_SECONDS = 5;

export interface PostgresOutboxOptions {
  claimLeaseSeconds?: number;
}

/** Short-lease atomic claim/acknowledge outbox store: no HTTP I/O runs inside a PostgreSQL transaction. */
export function postgresOutboxStore(
  pool: Pool,
  requestedSchema = "public",
  options?: PostgresOutboxOptions,
): OutboxStore & LeasedOutboxStore & {
  scanPendingRooms(after: string | undefined, limit: number): Promise<string[]>;
} {
  const schema = assertValidPgSchema(requestedSchema);
  const table = `"${schema}".room_events`;
  const claimLeaseSeconds = options?.claimLeaseSeconds ?? DEFAULT_CLAIM_LEASE_SECONDS;
  if (!Number.isFinite(claimLeaseSeconds) || claimLeaseSeconds < 0.1 || claimLeaseSeconds > 30) {
    throw new Error("Invalid outbox claim lease");
  }
  return {
    async scanPendingRooms(after, limit) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid outbox page size");
      const result = await pool.query<{ room_id: string }>(
        `SELECT room_id FROM (
           SELECT DISTINCT ON (room_id) room_id, retry_not_before FROM ${table}
           WHERE NOT dispatched AND NOT poison AND ($1::uuid IS NULL OR room_id > $1::uuid)
           ORDER BY room_id, version
         ) AS heads WHERE retry_not_before <= clock_timestamp() ORDER BY room_id LIMIT $2`,
        [after ?? null, limit],
      );
      return result.rows.map(row => row.room_id);
    },
    async claimHead(roomId: string): Promise<ClaimResult> {
      const result = await pool.query<{
        locked: boolean;
        hasPending: boolean;
        id: string | null;
        version: number | null;
        retryCount: number | null;
        previousRetryNotBefore: string | null;
        leaseUntil: string | null;
      }>(
        `WITH gate AS MATERIALIZED (
           SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked
         ),
         head AS MATERIALIZED (
           SELECT e.id, e.version, e.retry_count, e.retry_not_before
           FROM ${table} e, gate
           WHERE gate.locked
             AND e.room_id = $2
             AND NOT e.dispatched
             AND NOT e.poison
           ORDER BY e.version ASC
           LIMIT 1
           FOR UPDATE
         ),
         claimed AS (
           UPDATE ${table} e
           SET retry_not_before = clock_timestamp() + make_interval(secs => $3::double precision)
           FROM head
           WHERE e.id = head.id
             AND head.retry_not_before <= clock_timestamp()
           RETURNING e.id::text AS id, e.version, e.retry_count AS "retryCount",
                     head.retry_not_before::text AS "previousRetryNotBefore",
                     e.retry_not_before::text AS "leaseUntil"
         )
         SELECT
           gate.locked AS locked,
           EXISTS (SELECT 1 FROM head) AS "hasPending",
           claimed.id,
           claimed.version,
           claimed."retryCount",
           claimed."previousRetryNotBefore",
           claimed."leaseUntil"
         FROM gate
         LEFT JOIN claimed ON TRUE`,
        [`cinematch-outbox:${schema}:${roomId}`, roomId, claimLeaseSeconds],
      );
      const row = result.rows[0];
      if (!row || !row.locked) return { status: "busy" };
      if (row.id !== null && row.id !== undefined && row.version !== null && row.previousRetryNotBefore !== null && row.leaseUntil !== null) {
        return {
          status: "claimed",
          event: {
            id: row.id,
            version: row.version,
            retryCount: row.retryCount ?? 0,
            previousRetryNotBefore: row.previousRetryNotBefore,
            leaseUntil: row.leaseUntil,
          },
        };
      }
      return row.hasPending ? { status: "busy" } : { status: "idle" };
    },
    async markDispatched(roomId: string, id: string): Promise<void> {
      await pool.query(
        `UPDATE ${table} SET dispatched = TRUE, dispatched_at = NOW() WHERE room_id = $1 AND id = $2 AND NOT dispatched`,
        [roomId, id],
      );
    },
    async recordFailure(roomId: string, id: string, permanent: boolean, authorization: boolean, leaseUntil: string): Promise<void> {
      const initialDelay = authorization ? 60 : 1;
      const maxDelay = authorization ? 900 : 60;
      await pool.query(
        `UPDATE ${table}
         SET retry_count = LEAST(retry_count::bigint + 1, 2147483647),
             permanent_retry_count = permanent_retry_count + CASE WHEN $3 THEN 1 ELSE 0 END,
             poison = poison OR ($3 AND permanent_retry_count + 1 >= 3),
             retry_not_before = clock_timestamp() +
               make_interval(secs => LEAST($5::integer, $4::integer * (1 << LEAST(retry_count, 6))))
         WHERE room_id = $1 AND id = $2 AND NOT dispatched AND retry_not_before = $6::timestamptz`,
        [roomId, id, permanent, initialDelay, maxDelay, leaseUntil],
      );
    },
    async releaseLease(roomId: string, id: string, previousRetryNotBefore: string, leaseUntil: string): Promise<void> {
      await pool.query(
        `UPDATE ${table}
         SET retry_not_before = $3::timestamptz
         WHERE room_id = $1 AND id = $2 AND NOT dispatched AND retry_not_before = $4::timestamptz`,
        [roomId, id, previousRetryNotBefore, leaseUntil],
      );
    },
    async withRoomLock<T>(roomId: string, work: (outbox: LockedOutbox) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      let discardClient = false;
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout = '250ms'");
        // Per-room transaction lock ensures competing app instances cannot reorder sends.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`cinematch-outbox:${schema}:${roomId}`]);
        const outbox: LockedOutbox = {
          async readyHead(): Promise<PendingEvent | undefined> {
            const result = await client.query<{ id: string; version: number; retryCount: number; ready: boolean }>(
              `SELECT id::text, version, retry_count AS "retryCount", retry_not_before <= NOW() AS ready FROM ${table}
               WHERE room_id = $1 AND NOT dispatched AND NOT poison ORDER BY version ASC LIMIT 1`,
              [roomId],
            );
            const head = result.rows[0];
            return head?.ready ? head : undefined;
          },
          async markDispatched(id) {
            await client.query(`UPDATE ${table} SET dispatched = TRUE, dispatched_at = NOW() WHERE room_id = $1 AND id = $2 AND NOT dispatched`, [roomId, id]);
          },
          async recordFailure(id, permanent, authorization) {
            const initialDelay = authorization ? 60 : 1;
            const maxDelay = authorization ? 900 : 60;
            await client.query(
              `UPDATE ${table}
               SET retry_count = LEAST(retry_count::bigint + 1, 2147483647),
                   permanent_retry_count = permanent_retry_count + CASE WHEN $3 THEN 1 ELSE 0 END,
                   poison = poison OR ($3 AND permanent_retry_count + 1 >= 3),
                   retry_not_before = clock_timestamp() +
                     make_interval(secs => LEAST($5::integer, $4::integer * (1 << LEAST(retry_count, 6))))
               WHERE room_id = $1 AND id = $2 AND NOT dispatched`,
              [roomId, id, permanent, initialDelay, maxDelay],
            );
          },
        };
        const result = await work(outbox);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // The transaction may still hold its advisory lock. Destroy the session.
          discardClient = true;
        }
        throw error;
      } finally {
        client.release(discardClient || undefined);
      }
    },
  };
}
