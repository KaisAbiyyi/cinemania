import { emitRealtimeDiagnostic, roomToken } from "./diagnostics";
/** Outbox payloads are intentionally excluded: hints never include private votes. */
export type RoomHint = { roomId: string; version: number };
export class PermanentPublicationError extends Error {}
export class PublicationAuthorizationError extends Error {}
/**
 * The publisher already knows the provider is unavailable and made no request. The event stays
 * pending with its existing retry schedule: no database failure is recorded, so queued request
 * paths release their pooled connection immediately instead of each waiting out the provider timeout.
 */
export class PublicationDeferredError extends Error {}
export interface PendingEvent { id: string; version: number; /** Prior failed attempts recorded durably (diagnostics only). */ retryCount?: number }
export interface ClaimedEvent extends PendingEvent {
  /** Prior retry_not_before timestamp before the claim lease, restored if publication is deferred. */
  previousRetryNotBefore: string;
  /** Exact lease timestamp written by claimHead, used as a fencing predicate on failure or release. */
  leaseUntil: string;
}
export type ClaimResult =
  | { status: "claimed"; event: ClaimedEvent }
  | { status: "idle" }
  | { status: "busy" };
export interface LockedOutbox {
  readyHead(): Promise<PendingEvent | undefined>;
  markDispatched(id: string): Promise<void>;
  recordFailure(id: string, permanent: boolean, authorization: boolean): Promise<void>;
}
export interface OutboxStore {
  /** Holds an exclusive per-room lock until work settles. */
  withRoomLock<T>(roomId: string, work: (outbox: LockedOutbox) => Promise<T>): Promise<T>;
}
export interface LeasedOutboxStore {
  /** Atomically claims the ready head event with a short lease and releases DB locks before returning. */
  claimHead(roomId: string): Promise<ClaimResult>;
  markDispatched(roomId: string, id: string): Promise<void>;
  recordFailure(roomId: string, id: string, permanent: boolean, authorization: boolean, leaseUntil: string): Promise<void>;
  releaseLease(roomId: string, id: string, previousRetryNotBefore: string, leaseUntil: string): Promise<void>;
}

function isLeasedOutboxStore(store: OutboxStore | LeasedOutboxStore): store is LeasedOutboxStore {
  return "claimHead" in store && typeof store.claimHead === "function";
}

async function dispatchWithLease(
  roomId: string,
  store: LeasedOutboxStore,
  publish: (hint: RoomHint) => Promise<void>,
): Promise<boolean> {
  let last = -1;
  for (let sent = 0; sent < 3; sent++) {
    // Phase 1: Short atomic claim in PostgreSQL; connection and advisory lock are released before HTTP I/O.
    const claim = await store.claimHead(roomId);
    if (claim.status === "idle") return true;
    if (claim.status === "busy") return false;
    const event = claim.event;
    if (!Number.isSafeInteger(event.version) || event.version <= last) {
      throw new Error("Outbox events are not strictly ordered");
    }
    last = event.version;
    const version = event.version;
    const attempt = (event.retryCount ?? 0) + 1;
    const outcome = (name: "marked" | "retry_scheduled" | "deferred" | "permanent_rejection") =>
      emitRealtimeDiagnostic("OUTBOX", { r: roomToken(roomId), v: version, attempt, outcome: name });

    // Phase 2: Outbound HTTP publish executes completely outside any DB transaction or pooled connection.
    try {
      await publish({ roomId, version });
    } catch (error) {
      if (error instanceof PublicationDeferredError) {
        await store.releaseLease(roomId, event.id, event.previousRetryNotBefore, event.leaseUntil);
        outcome("deferred");
        return false;
      }
      const permanent = error instanceof PermanentPublicationError;
      await store.recordFailure(
        roomId,
        event.id,
        permanent,
        error instanceof PublicationAuthorizationError,
        event.leaseUntil,
      );
      outcome(permanent ? "permanent_rejection" : "retry_scheduled");
      if (permanent) console.error("[CINEMATCH_REALTIME_REJECTED] Check provider payload limits and quarantined events.");
      return false;
    }

    // Phase 3: Short atomic acknowledgement; on ack loss, best-effort fenced release enables immediate replay.
    try {
      await store.markDispatched(roomId, event.id);
    } catch (error) {
      try {
        await store.releaseLease(roomId, event.id, event.previousRetryNotBefore, event.leaseUntil);
      } catch { /* Preserve the original acknowledgement error; the short lease bounds recovery. */ }
      throw error;
    }
    outcome("marked");
  }
  return true;
}

/** Publish in durable head order. An ambiguous acknowledgement can replay the head. */
export async function dispatchPendingEvents(
  roomId: string,
  store: OutboxStore | LeasedOutboxStore,
  publish: (hint: RoomHint) => Promise<void>,
): Promise<boolean> {
  if (isLeasedOutboxStore(store)) {
    return dispatchWithLease(roomId, store, publish);
  }
  let last = -1;
  for (let sent = 0; sent < 3; sent++) {
    // Commit this acknowledgement before sending a later version. If this transaction
    // rolls back, only the current head can have been sent without a durable mark.
    const result = await store.withRoomLock(roomId, async (outbox) => {
      const event = await outbox.readyHead();
      if (!event) return "idle";
      if (!Number.isSafeInteger(event.version) || event.version <= last) {
        throw new Error("Outbox events are not strictly ordered");
      }
      last = event.version;
      const version = event.version;
      const attempt = (event.retryCount ?? 0) + 1;
      const outcome = (name: "marked" | "retry_scheduled" | "deferred" | "permanent_rejection") =>
        emitRealtimeDiagnostic("OUTBOX", { r: roomToken(roomId), v: version, attempt, outcome: name });
      try {
        await publish({ roomId, version: event.version });
      } catch (error) {
        if (error instanceof PublicationDeferredError) { outcome("deferred"); return "pending"; }
        const permanent = error instanceof PermanentPublicationError;
        await outbox.recordFailure(event.id, permanent, error instanceof PublicationAuthorizationError);
        outcome(permanent ? "permanent_rejection" : "retry_scheduled");
        if (permanent) console.error("[CINEMATCH_REALTIME_REJECTED] Check provider payload limits and quarantined events.");
        return "pending";
      }
      await outbox.markDispatched(event.id);
      outcome("marked");
      return "sent";
    });
    if (result !== "sent") return result === "idle";
  }
  return true;
}
