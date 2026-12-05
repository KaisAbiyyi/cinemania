import crypto from "node:crypto";
import type { Client, Pool, PoolClient } from "pg";
import {
  Room,
  RoomParticipant,
  Round,
  RoundParticipant,
  Candidate,
  Vote,
  RoomEvent,
  VoteType,
  MIN_PARTICIPANTS,
  MAX_PARTICIPANTS,
  DEFAULT_INACTIVITY_TTL_SECONDS,
  DEFAULT_RECONNECT_GRACE_SECONDS,
  DECK_SIZE,
} from "../../../db/schema";
import {
  canonicalSerializeDeckFilter,
  resolveEffectiveRoomDeckFilter,
  type CanonicalRoomDeckFilter,
} from "@/lib/schemas/roomDeck";
import { CapabilityAuthError } from "../auth/guestCapability";
import {
  assertValidTransition,
  calculateGraceExpiryTimestamp,
  DeckEmptyError,
  isRoomRecordExpired,
  RoomNotExhaustedError,
  selectDeterministicHostSuccessor,
  validateStartRoundPrerequisites,
} from "./stateMachine";
import {
  SystemClock,
  type GraceRoomSweepOutcome,
  type SyntheticClock,
} from "./expiryWorker";
import { evaluateGraceTimeoutPlan } from "./finishPolicy";
import {
  DEFAULT_CODE_GENERATION_MAX_RETRIES,
  RoomCodeGenerationError,
  generateRoomCode,
} from "./roomCode";
import {
  CreateRoomOptions,
  CandidateInput,
  LeaveLobbyResult,
  StartLobbyRoundOptions,
  StartLobbyRoundResult,
  RetryRoundOptions,
  RetryRoundResult,
  UpdatePresenceResult,
  UpdateDeckFilterResult,
  RecordVoteOptions,
  RecordVoteResult,
  assertValidUniqueRoundCandidates,
  computeCanonicalLobbyFilterJson,
  RoomNotFoundError,
  ParticipantNotFoundError,
  RoundNotFoundError,
  CandidateNotFoundError,
  RoomCapacityError,
  RoomExpiredError,
} from "./roomRepository";
import {
  CandidateOutOfOrderError,
  evaluateDeckProgression,
  FrozenRosterMissingError,
  ImmutableVoteError,
  MissingMigrationSchemaError,
  normalizeOperationId,
  OperationConflictError,
  VoterNotEligibleError,
} from "./votingEngine";

export function assertValidPgSchema(schema?: string): string | undefined {
  if (!schema) return undefined;
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema identifier: '${schema}'`);
  }
  return schema;
}

export interface PostgresRepositoryOptions {
  schema?: string;
  enforceMigrationAuthority?: boolean;
  clock?: SyntheticClock;
}

type Queryable = Client | Pool | PoolClient;

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "string") return new Date(val).toISOString();
  return String(val);
}

export function normalizeRoom(row: Record<string, unknown>): Room {
  return {
    id: String(row.id),
    code: String(row.code),
    status: row.status as Room["status"],
    host_participant_id: row.host_participant_id ? String(row.host_participant_id) : null,
    state_version: Number(row.state_version),
    participant_count: Number(row.participant_count),
    matched_movie_id: row.matched_movie_id !== null && row.matched_movie_id !== undefined ? Number(row.matched_movie_id) : null,
    current_round_id: row.current_round_id ? String(row.current_round_id) : null,
    deck_filter: typeof row.deck_filter === "string" ? JSON.parse(row.deck_filter) : (row.deck_filter as Record<string, unknown> || null),
    inactivity_ttl_seconds: Number(row.inactivity_ttl_seconds),
    last_activity_at: toIso(row.last_activity_at),
    expires_at: toIso(row.expires_at),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

export function normalizeParticipant(row: Record<string, unknown>): RoomParticipant {
  return {
    room_id: String(row.room_id),
    participant_id: String(row.participant_id),
    display_name: String(row.display_name),
    role: row.role as RoomParticipant["role"],
    is_connected: Boolean(row.is_connected),
    joined_at: toIso(row.joined_at),
    last_seen_at: toIso(row.last_seen_at),
  };
}

function normalizeRound(row: Record<string, unknown>): Round {
  return {
    id: String(row.id),
    room_id: String(row.room_id),
    round_number: Number(row.round_number),
    status: row.status as Round["status"],
    started_at: toIso(row.started_at),
    completed_at: row.completed_at ? toIso(row.completed_at) : null,
  };
}

export function normalizeRoundParticipant(row: Record<string, unknown>): RoundParticipant {
  return {
    room_id: String(row.room_id),
    round_id: String(row.round_id),
    participant_id: String(row.participant_id),
    frozen_role: row.frozen_role as RoundParticipant["frozen_role"],
    joined_at: toIso(row.joined_at),
    frozen_at: toIso(row.frozen_at),
  };
}

export function normalizeCandidate(row: Record<string, unknown>): Candidate {
  return {
    id: String(row.id),
    round_id: String(row.round_id),
    room_id: String(row.room_id),
    movie_id: Number(row.movie_id),
    position: Number(row.position),
    title: String(row.title),
    poster_path: row.poster_path ? String(row.poster_path) : null,
    overview: row.overview ? String(row.overview) : null,
    release_date: row.release_date ? String(row.release_date) : null,
    vote_average: row.vote_average !== null && row.vote_average !== undefined ? Number(row.vote_average) : null,
  };
}

export function normalizeVote(row: Record<string, unknown>): Vote {
  return {
    id: String(row.id),
    room_id: String(row.room_id),
    round_id: String(row.round_id),
    participant_id: String(row.participant_id),
    candidate_id: String(row.candidate_id),
    movie_id: Number(row.movie_id),
    vote: row.vote as Vote["vote"],
    operation_id:
      row.operation_id !== undefined && row.operation_id !== null
        ? String(row.operation_id)
        : null,
    created_at: toIso(row.created_at),
  };
}

function normalizeRoomEvent(row: Record<string, unknown>): RoomEvent {
  return {
    id: Number(row.id),
    room_id: String(row.room_id),
    version: Number(row.version),
    event_type: row.event_type as RoomEvent["event_type"],
    payload: typeof row.payload === "string" ? JSON.parse(row.payload) : (row.payload as Record<string, unknown> || {}),
    dispatched: Boolean(row.dispatched),
    dispatched_at: row.dispatched_at ? toIso(row.dispatched_at) : null,
    retry_count: Number(row.retry_count || 0),
    poison: Boolean(row.poison),
    created_at: toIso(row.created_at),
  };
}

/**
 * Production-ready authoritative PostgreSQL Room Repository.
 * Executes server-authoritative state transitions, row-level locking (SELECT ... FOR UPDATE),
 * referential integrity validation, and transactional outbox event insertion.
 */
export class PostgresRoomRepository {
  private readonly db: Queryable;
  private readonly schema?: string;
  private readonly enforceMigrationAuthority: boolean;
  private readonly clock: SyntheticClock;
  private authoritySchemaVerified = false;

  constructor(db: Queryable, options?: PostgresRepositoryOptions) {
    this.db = db;
    this.schema = assertValidPgSchema(options?.schema);
    this.enforceMigrationAuthority = Boolean(
      options?.enforceMigrationAuthority || process.env.NODE_ENV === "production"
    );
    this.clock = options?.clock ?? new SystemClock();
  }

  private now(): Date {
    return this.clock.now();
  }

  /**
   * Helper to execute a query using an active client, ensuring the schema search path is active.
   */
  private async executeQuery(client: Queryable, text: string, params: unknown[] = []) {
    return client.query(text, params);
  }

  /**
   * Executes a callback within a managed transaction block with search path applied.
   */
  public async withTransaction<T>(
    fn: (client: Client | PoolClient) => Promise<T>,
    beginSql = "BEGIN;"
  ): Promise<T> {
    const isPool = "totalCount" in this.db && typeof (this.db as { connect?: unknown }).connect === "function";
    const client = isPool ? await (this.db as Pool).connect() : (this.db as Client | PoolClient);
    const shouldRelease = isPool && "release" in client;
    // If ROLLBACK fails, the session may still hold an open transaction and row locks. Destroy it
    // instead of returning it to the pool, so the next request cannot inherit the open transaction.
    let discardClient = false;

    try {
      if (this.schema) {
        await client.query(`SET search_path TO "${this.schema}", pg_temp;`);
      }
      await client.query(beginSql);
      const result = await fn(client);
      await client.query("COMMIT;");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK;");
      } catch {
        discardClient = true;
      }
      throw err;
    } finally {
      if (shouldRelease && "release" in client) {
        (client as PoolClient).release(discardClient || undefined);
      }
    }
  }

  /**
   * Executes a callback with an active client.
   */
  private async withClient<T>(fn: (client: Client | PoolClient) => Promise<T>): Promise<T> {
    const isPool = "totalCount" in this.db && typeof (this.db as { connect?: unknown }).connect === "function";
    const client = isPool ? await (this.db as Pool).connect() : (this.db as Client | PoolClient);
    const shouldRelease = isPool && "release" in client;

    try {
      if (this.schema) {
        await client.query(`SET search_path TO "${this.schema}", pg_temp;`);
      }
      return await fn(client);
    } finally {
      if (shouldRelease && "release" in client) {
        (client as PoolClient).release();
      }
    }
  }

  private async createRoomWithClient(
    client: Client | PoolClient,
    options: CreateRoomOptions
  ): Promise<{ room: Room; host: RoomParticipant }> {
    const roomId = crypto.randomUUID();
    const hostParticipantId = options.hostParticipantId || crypto.randomUUID();
    const ttlSeconds = options.inactivityTtlSeconds || DEFAULT_INACTIVITY_TTL_SECONDS;
    const now = this.now();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

    const codeGenerator = options.codeGenerator ?? generateRoomCode;
    const maxAttempts = Math.max(1, options.maxCodeAttempts ?? DEFAULT_CODE_GENERATION_MAX_RETRIES);
    let roomCode = "";
    let attempts = 0;

    while (attempts < maxAttempts) {
      attempts++;
      const candidateCode = codeGenerator();
      const existing = await client.query("SELECT 1 FROM rooms WHERE code = $1 LIMIT 1;", [candidateCode]);
      if (existing.rows.length > 0) {
        continue;
      }

      // Step 1: Insert Room under savepoint so unique-code race retries do not abort the transaction
      await client.query("SAVEPOINT sp_create_room_code;");
      try {
        await client.query(
          `INSERT INTO rooms (
            id, code, status, host_participant_id, state_version, participant_count,
            matched_movie_id, current_round_id, deck_filter, inactivity_ttl_seconds,
            last_activity_at, expires_at, created_at, updated_at
          ) VALUES ($1, $2, 'LOBBY', NULL, 1, 1, NULL, NULL, $3, $4, $5, $6, $5, $5);`,
          [
            roomId,
            candidateCode,
            options.deckFilter ? JSON.stringify(options.deckFilter) : null,
            ttlSeconds,
            nowIso,
            expiresAt,
          ]
        );
        await client.query("RELEASE SAVEPOINT sp_create_room_code;");
        roomCode = candidateCode;
        break;
      } catch (insertErr: unknown) {
        await client.query("ROLLBACK TO SAVEPOINT sp_create_room_code;");
        const pgCode =
          typeof insertErr === "object" && insertErr !== null && "code" in insertErr
            ? String((insertErr as { code?: unknown }).code)
            : "";
        const pgConstraint =
          typeof insertErr === "object" && insertErr !== null && "constraint" in insertErr
            ? String((insertErr as { constraint?: unknown }).constraint)
            : "";
        if (pgCode === "23505" && (!pgConstraint || pgConstraint.includes("code"))) {
          continue;
        }
        throw insertErr;
      }
    }

    if (!roomCode) {
      throw new RoomCodeGenerationError(
        `Failed to generate unique room code after ${maxAttempts} attempts`
      );
    }

    // Step 2: Insert Host in room_participants
    await client.query(
      `INSERT INTO room_participants (
        room_id, participant_id, display_name, role, is_connected, joined_at, last_seen_at
      ) VALUES ($1, $2, $3, 'HOST', true, $4, $4);`,
      [roomId, hostParticipantId, options.hostDisplayName, nowIso]
    );

    // Step 3: Link host_participant_id in rooms
    await client.query(
      "UPDATE rooms SET host_participant_id = $1 WHERE id = $2;",
      [hostParticipantId, roomId]
    );

    // Step 4: Emit ROOM_CREATED outbox event
    await client.query(
      `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
       VALUES ($1, 1, 'ROOM_CREATED', $2, false, 0, false, $3);`,
      [
        roomId,
        JSON.stringify({
          roomCode,
          hostParticipantId,
          hostDisplayName: options.hostDisplayName,
        }),
        nowIso,
      ]
    );

    const roomRes = await client.query("SELECT * FROM rooms WHERE id = $1;", [roomId]);
    const hostRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 AND participant_id = $2;",
      [roomId, hostParticipantId]
    );

    return {
      room: normalizeRoom(roomRes.rows[0]),
      host: normalizeParticipant(hostRes.rows[0]),
    };
  }

  private async joinRoomWithClient(
    client: Client | PoolClient,
    roomId: string,
    participantId: string,
    displayName: string,
    beforeJoinLocked?: (client: Client | PoolClient, room: Room) => Promise<void>
  ): Promise<{ room: Room; participant: RoomParticipant; rejoined: boolean }> {
    const now = this.now();
    const nowIso = now.toISOString();

    // Acquire exclusive lock on the room to serialize concurrent joins
    const roomRes = await client.query("SELECT * FROM rooms WHERE id = $1 FOR UPDATE;", [roomId]);
    if (roomRes.rows.length === 0) {
      throw new RoomNotFoundError(`Room ${roomId} does not exist.`);
    }
    const room = normalizeRoom(roomRes.rows[0]);

    if (isRoomRecordExpired(room, now)) {
      throw new RoomExpiredError(`Room '${room.code}' has expired.`);
    }

    if (beforeJoinLocked) {
      await beforeJoinLocked(client, room);
    }

    // 1. Idempotency check FIRST
    const existingRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 AND participant_id = $2;",
      [roomId, participantId]
    );
    if (existingRes.rows.length > 0) {
      const existing = normalizeParticipant(existingRes.rows[0]);
      const wasDisconnected = !existing.is_connected;
      const newExpiresAt = new Date(now.getTime() + room.inactivity_ttl_seconds * 1000).toISOString();
      await client.query(
        "UPDATE room_participants SET last_seen_at = $1, is_connected = true WHERE room_id = $2 AND participant_id = $3;",
        [nowIso, roomId, participantId]
      );
      if (wasDisconnected) {
        const nextVersion = room.state_version + 1;
        await client.query(
          "UPDATE rooms SET state_version = $1, last_activity_at = $2, expires_at = $3, updated_at = $2 WHERE id = $4;",
          [nextVersion, nowIso, newExpiresAt, roomId]
        );
        await client.query(
          `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
           VALUES ($1, $2, 'PARTICIPANT_RECONNECTED', $3, false, 0, false, $4);`,
          [roomId, nextVersion, JSON.stringify({ participantId }), nowIso]
        );
      } else {
        await client.query(
          "UPDATE rooms SET last_activity_at = $1, expires_at = $2, updated_at = $1 WHERE id = $3;",
          [nowIso, newExpiresAt, roomId]
        );
      }
      const updatedRoomRes = await client.query("SELECT * FROM rooms WHERE id = $1;", [roomId]);
      const updatedPartRes = await client.query(
        "SELECT * FROM room_participants WHERE room_id = $1 AND participant_id = $2;",
        [roomId, participantId]
      );
      const updatedRoom = updatedRoomRes.rows.length > 0 ? normalizeRoom(updatedRoomRes.rows[0]) : {
        ...room,
        state_version: wasDisconnected ? room.state_version + 1 : room.state_version,
        last_activity_at: nowIso,
        expires_at: newExpiresAt,
        updated_at: nowIso,
      };
      const updatedParticipant = updatedPartRes.rows.length > 0
        ? normalizeParticipant(updatedPartRes.rows[0])
        : {
            ...existing,
            last_seen_at: nowIso,
            is_connected: true,
          };
      return {
        room: updatedRoom,
        participant: updatedParticipant,
        rejoined: true,
      };
    }

    // 2. Room lifecycle check
    if (room.status !== "LOBBY") {
      throw new RoomCapacityError(
        `Cannot join room: status is '${room.status}', but must be 'LOBBY'.`,
        "ROOM_NOT_JOINABLE"
      );
    }

    // 3. Capacity check
    if (room.participant_count >= MAX_PARTICIPANTS) {
      throw new RoomCapacityError(
        `Room has reached maximum capacity of ${MAX_PARTICIPANTS} participants.`,
        "ROOM_FULL"
      );
    }

    // 4. Insert participant
    await client.query(
      `INSERT INTO room_participants (
        room_id, participant_id, display_name, role, is_connected, joined_at, last_seen_at
      ) VALUES ($1, $2, $3, 'MEMBER', true, $4, $4);`,
      [roomId, participantId, displayName, nowIso]
    );

    const nextVersion = room.state_version + 1;
    const newParticipantCount = room.participant_count + 1;
    const newExpiresAt = new Date(now.getTime() + room.inactivity_ttl_seconds * 1000).toISOString();

    // 5. Update room state_version, participant_count, and extend expires_at
    await client.query(
      `UPDATE rooms
       SET state_version = $1, participant_count = $2, last_activity_at = $3, expires_at = $4, updated_at = $3
       WHERE id = $5;`,
      [nextVersion, newParticipantCount, nowIso, newExpiresAt, roomId]
    );

    // 6. Insert PARTICIPANT_JOINED outbox event
    await client.query(
      `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
       VALUES ($1, $2, 'PARTICIPANT_JOINED', $3, false, 0, false, $4);`,
      [
        roomId,
        nextVersion,
        JSON.stringify({ participantId, displayName, participantCount: newParticipantCount }),
        nowIso,
      ]
    );

    const updatedRoomRes = await client.query("SELECT * FROM rooms WHERE id = $1;", [roomId]);
    const partRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 AND participant_id = $2;",
      [roomId, participantId]
    );
    return {
      room: normalizeRoom(updatedRoomRes.rows[0]),
      participant: normalizeParticipant(partRes.rows[0]),
      rejoined: false,
    };
  }

  /**
   * Creates a new room in LOBBY status and registers the host participant.
   */
  async createRoom(options: CreateRoomOptions): Promise<{ room: Room; host: RoomParticipant }> {
    return this.withTransaction((client) => this.createRoomWithClient(client, options));
  }

  /**
   * Executes room creation plus caller-supplied follow-up work on the same
   * transaction client prior to COMMIT.
   */
  async createRoomWithTx<T>(
    options: CreateRoomOptions,
    afterRoomCreated: (
      client: Client | PoolClient,
      created: { room: Room; host: RoomParticipant }
    ) => Promise<T>
  ): Promise<T> {
    return this.withTransaction(async (client) => {
      const created = await this.createRoomWithClient(client, options);
      return afterRoomCreated(client, created);
    });
  }

  /**
   * Joins an existing room in LOBBY status.
   * Enforces idempotency before capacity check.
   */
  async joinRoom(roomId: string, participantId: string, displayName: string): Promise<RoomParticipant> {
    return this.withTransaction(async (client) => {
      const joined = await this.joinRoomWithClient(client, roomId, participantId, displayName);
      return joined.participant;
    });
  }

  /**
   * Executes join/reconnect plus locked session generation verification/initialization
   * and coherent snapshot read within one PostgreSQL transaction.
   */
  async joinRoomWithTx<T>(
    roomId: string,
    participantId: string,
    displayName: string,
    callbacks: {
      beforeJoinLocked?: (client: Client | PoolClient, room: Room) => Promise<void>;
      afterJoin: (
        client: Client | PoolClient,
        joined: { room: Room; participant: RoomParticipant; rejoined: boolean }
      ) => Promise<T>;
    }
  ): Promise<T> {
    return this.withTransaction(async (client) => {
      const joined = await this.joinRoomWithClient(
        client,
        roomId,
        participantId,
        displayName,
        callbacks.beforeJoinLocked
      );
      return callbacks.afterJoin(client, joined);
    });
  }

  private async leaveLobbyWithClient(
    client: Client | PoolClient,
    roomId: string,
    participantId: string,
    beforeLeaveLocked?: (client: Client | PoolClient, room: Room) => Promise<void>
  ): Promise<LeaveLobbyResult> {
    const now = this.now();
    const nowIso = now.toISOString();

    const roomRes = await client.query("SELECT * FROM rooms WHERE id = $1 FOR UPDATE;", [roomId]);
    if (roomRes.rows.length === 0) {
      throw new RoomNotFoundError(`Room ${roomId} does not exist.`);
    }
    const room = normalizeRoom(roomRes.rows[0]);

    if (isRoomRecordExpired(room, now)) {
      throw new RoomExpiredError(`Room '${room.code}' has expired.`);
    }

    if (beforeLeaveLocked) {
      await beforeLeaveLocked(client, room);
    }

    const partRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 AND participant_id = $2;",
      [roomId, participantId]
    );
    if (partRes.rows.length === 0) {
      throw new CapabilityAuthError(
        403,
        "PARTICIPANT_NOT_IN_ROOM",
        "Guest is not a member of this room."
      );
    }
    const participant = normalizeParticipant(partRes.rows[0]);

    if (room.status !== "LOBBY") {
      throw new RoomCapacityError(
        `Cannot leave lobby roster: room status is '${room.status}', not 'LOBBY'. Frozen voter roster is locked.`,
        "LOBBY_LEAVE_CLOSED"
      );
    }

    const allPartsRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
      [roomId]
    );
    const participants = allPartsRes.rows.map((row) => normalizeParticipant(row));

    const hasVotesRes = await client.query(
      "SELECT 1 FROM votes WHERE room_id = $1 AND participant_id = $2 LIMIT 1;",
      [roomId, participantId]
    );
    const hasVotes = hasVotesRes.rows.length > 0;
    const remaining = participants.filter(
      (p) => p.participant_id.toLowerCase() !== participantId.toLowerCase()
    );
    const remainingConnected = remaining.filter((p) => Boolean(p.is_connected));

    if (participants.length <= 1 || remainingConnected.length === 0) {
      assertValidTransition(room.status, "EXPIRED", "Last participant left lobby");
      const nextVersion = room.state_version + 1;

      await client.query(
        "UPDATE room_participants SET is_connected = false, last_seen_at = $1 WHERE room_id = $2 AND participant_id = $3;",
        [nowIso, roomId, participantId]
      );

      await client.query(
        `UPDATE rooms
         SET status = 'EXPIRED', state_version = $1, last_activity_at = $2, expires_at = $2, updated_at = $2
         WHERE id = $3;`,
        [nextVersion, nowIso, roomId]
      );

      await client.query(
        `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
         VALUES ($1, $2, 'ROOM_EXPIRED', $3, false, 0, false, $4);`,
        [
          roomId,
          nextVersion,
          JSON.stringify({ reason: "LAST_PARTICIPANT_LEFT", participantId }),
          nowIso,
        ]
      );

      const updatedRoomRes = await client.query("SELECT * FROM rooms WHERE id = $1;", [roomId]);
      const updatedPartsRes = await client.query(
        "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
        [roomId]
      );

      return {
        room: normalizeRoom(updatedRoomRes.rows[0]),
        participants: updatedPartsRes.rows.map((row) => normalizeParticipant(row)),
        leftParticipantId: participantId,
        roomClosed: true,
        hostTransferredTo: null,
      };
    }

    const wasHost =
      room.host_participant_id?.toLowerCase() === participantId.toLowerCase();
    const nextHost = wasHost
      ? selectDeterministicHostSuccessor(participants, participantId, {
          requireConnected: true,
        })
      : null;

    if (hasVotes) {
      await client.query(
        "UPDATE room_participants SET is_connected = false, role = 'MEMBER', last_seen_at = $1 WHERE room_id = $2 AND participant_id = $3;",
        [nowIso, roomId, participantId]
      );
    } else {
      await client.query(
        "DELETE FROM room_participants WHERE room_id = $1 AND participant_id = $2;",
        [roomId, participantId]
      );
    }

    if (nextHost) {
      await client.query(
        "UPDATE room_participants SET role = 'HOST' WHERE room_id = $1 AND participant_id = $2;",
        [roomId, nextHost.participant_id]
      );
    }

    const leaveVersion = room.state_version + 1;
    const finalVersion = nextHost ? room.state_version + 2 : leaveVersion;
    const newExpiresAt = new Date(
      now.getTime() + room.inactivity_ttl_seconds * 1000
    ).toISOString();
    const nextHostId = nextHost ? nextHost.participant_id : room.host_participant_id;
    const nextParticipantCount = hasVotes ? participants.length : remaining.length;

    await client.query(
      `UPDATE rooms
       SET host_participant_id = $1, participant_count = $2, state_version = $3,
           last_activity_at = $4, expires_at = $5, updated_at = $4
       WHERE id = $6;`,
      [nextHostId, nextParticipantCount, finalVersion, nowIso, newExpiresAt, roomId]
    );

    await client.query(
      `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
       VALUES ($1, $2, 'PARTICIPANT_LEFT', $3, false, 0, false, $4);`,
      [
        roomId,
        leaveVersion,
        JSON.stringify({
          displayName: participant.display_name,
          participantCount: nextParticipantCount,
          hostTransferred: Boolean(nextHost),
        }),
        nowIso,
      ]
    );

    if (nextHost) {
      await client.query(
        `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
         VALUES ($1, $2, 'HOST_TRANSFERRED', $3, false, 0, false, $4);`,
        [
          roomId,
          finalVersion,
          JSON.stringify({
            newHostDisplayName: nextHost.display_name,
            participantCount: nextParticipantCount,
          }),
          nowIso,
        ]
      );
    }

    const updatedRoomRes = await client.query("SELECT * FROM rooms WHERE id = $1;", [roomId]);
    const updatedPartsRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
      [roomId]
    );
    const updatedParticipants = updatedPartsRes.rows.map((row) => normalizeParticipant(row));
    const updatedHost = nextHost
      ? updatedParticipants.find(
          (p) => p.participant_id.toLowerCase() === nextHost.participant_id.toLowerCase()
        ) ?? null
      : null;

    return {
      room: normalizeRoom(updatedRoomRes.rows[0]),
      participants: updatedParticipants,
      leftParticipantId: participantId,
      roomClosed: false,
      hostTransferredTo: updatedHost,
    };
  }

  async leaveLobby(roomId: string, participantId: string): Promise<LeaveLobbyResult> {
    return this.withTransaction((client) =>
      this.leaveLobbyWithClient(client, roomId, participantId)
    );
  }

  async leaveLobbyWithTx<T>(
    roomId: string,
    participantId: string,
    callbacks: {
      beforeLeaveLocked?: (client: Client | PoolClient, room: Room) => Promise<void>;
      afterLeave: (client: Client | PoolClient, left: LeaveLobbyResult) => Promise<T>;
    }
  ): Promise<T> {
    return this.withTransaction(async (client) => {
      const left = await this.leaveLobbyWithClient(
        client,
        roomId,
        participantId,
        callbacks.beforeLeaveLocked
      );
      return callbacks.afterLeave(client, left);
    });
  }

  private async updateRoomDeckFilterWithClient(
    client: Client | PoolClient,
    roomId: string,
    actorParticipantId: string,
    deckFilter: CanonicalRoomDeckFilter,
    beforeUpdateLocked?: (client: Client | PoolClient, room: Room) => Promise<void>
  ): Promise<UpdateDeckFilterResult> {
    const now = this.now();
    const nowIso = now.toISOString();

    const roomRes = await client.query("SELECT * FROM rooms WHERE id = $1 FOR UPDATE;", [roomId]);
    if (roomRes.rows.length === 0) {
      throw new RoomNotFoundError(`Room ${roomId} does not exist.`);
    }
    const room = normalizeRoom(roomRes.rows[0]);

    if (isRoomRecordExpired(room, now)) {
      throw new RoomExpiredError(`Room '${room.code}' has expired.`);
    }

    if (beforeUpdateLocked) {
      await beforeUpdateLocked(client, room);
    }

    const actorRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 AND participant_id = $2;",
      [roomId, actorParticipantId]
    );
    if (actorRes.rows.length === 0) {
      throw new CapabilityAuthError(
        403,
        "PARTICIPANT_NOT_IN_ROOM",
        "Guest is not a member of this room."
      );
    }
    const actor = normalizeParticipant(actorRes.rows[0]);
    const authoritativeIsHost =
      actor.role === "HOST" &&
      room.host_participant_id?.toLowerCase() === actor.participant_id.toLowerCase();
    if (!authoritativeIsHost) {
      throw new CapabilityAuthError(
        403,
        "HOST_ONLY_ACTION",
        "Only the room host can update room filters."
      );
    }

    if (room.status !== "LOBBY") {
      throw new RoomCapacityError(
        `Cannot update filters: room status is '${room.status}', filters lock once round starts.`,
        "FILTER_LOCKED"
      );
    }

    const nextVersion = room.state_version + 1;
    const newExpiresAt = new Date(
      now.getTime() + room.inactivity_ttl_seconds * 1000
    ).toISOString();

    await client.query(
      "UPDATE room_participants SET last_seen_at = $1, is_connected = true WHERE room_id = $2 AND participant_id = $3;",
      [nowIso, roomId, actorParticipantId]
    );

    await client.query(
      `UPDATE rooms
       SET deck_filter = $1::jsonb, state_version = $2,
           last_activity_at = $3, expires_at = $4, updated_at = $3
       WHERE id = $5;`,
      [JSON.stringify(deckFilter), nextVersion, nowIso, newExpiresAt, roomId]
    );

    await client.query(
      `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
       VALUES ($1, $2, 'DECK_FILTER_UPDATED', $3, false, 0, false, $4);`,
      [roomId, nextVersion, JSON.stringify({ deckFilter }), nowIso]
    );

    const updatedRoomRes = await client.query("SELECT * FROM rooms WHERE id = $1;", [roomId]);
    const partsRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
      [roomId]
    );

    return {
      room: normalizeRoom(updatedRoomRes.rows[0]),
      participants: partsRes.rows.map((row) => normalizeParticipant(row)),
    };
  }

  async updateRoomDeckFilter(
    roomId: string,
    actorParticipantId: string,
    deckFilter: CanonicalRoomDeckFilter
  ): Promise<UpdateDeckFilterResult> {
    return this.withTransaction((client) =>
      this.updateRoomDeckFilterWithClient(client, roomId, actorParticipantId, deckFilter)
    );
  }

  async updateRoomDeckFilterWithTx<T>(
    roomId: string,
    actorParticipantId: string,
    deckFilter: CanonicalRoomDeckFilter,
    callbacks: {
      beforeUpdateLocked?: (client: Client | PoolClient, room: Room) => Promise<void>;
      afterUpdate: (client: Client | PoolClient, updated: UpdateDeckFilterResult) => Promise<T>;
    }
  ): Promise<T> {
    return this.withTransaction(async (client) => {
      const updated = await this.updateRoomDeckFilterWithClient(
        client,
        roomId,
        actorParticipantId,
        deckFilter,
        callbacks.beforeUpdateLocked
      );
      return callbacks.afterUpdate(client, updated);
    });
  }

  private async startLobbyRoundWithClient(
    client: Client | PoolClient,
    roomId: string,
    actorParticipantId: string,
    beforeStartLocked?: (client: Client | PoolClient, room: Room) => Promise<void>,
    options?: StartLobbyRoundOptions
  ): Promise<StartLobbyRoundResult> {
    const now = this.now();
    const nowIso = now.toISOString();

    const roomRes = await client.query("SELECT * FROM rooms WHERE id = $1 FOR UPDATE;", [roomId]);
    if (roomRes.rows.length === 0) {
      throw new RoomNotFoundError(`Room ${roomId} does not exist.`);
    }
    const room = normalizeRoom(roomRes.rows[0]);

    if (isRoomRecordExpired(room, now)) {
      throw new RoomExpiredError(`Room '${room.code}' has expired.`);
    }

    if (beforeStartLocked) {
      await beforeStartLocked(client, room);
    }

    const actorRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 AND participant_id = $2;",
      [roomId, actorParticipantId]
    );
    if (actorRes.rows.length === 0) {
      throw new CapabilityAuthError(
        403,
        "PARTICIPANT_NOT_IN_ROOM",
        "Guest is not a member of this room."
      );
    }
    const actor = normalizeParticipant(actorRes.rows[0]);
    const authoritativeIsHost =
      actor.role === "HOST" &&
      room.host_participant_id?.toLowerCase() === actor.participant_id.toLowerCase();
    if (!authoritativeIsHost) {
      throw new CapabilityAuthError(
        403,
        "HOST_ONLY_ACTION",
        "Only the room host can perform this action."
      );
    }

    if (room.status !== "LOBBY") {
      const statusCode =
        room.status === "MATCHED"
          ? "ROOM_ALREADY_MATCHED"
          : room.status === "EXHAUSTED"
            ? "ROOM_ALREADY_EXHAUSTED"
            : "ROOM_ALREADY_ACTIVE";
      throw new RoomCapacityError(
        `Cannot start round: room status is '${room.status}', but must be 'LOBBY'.`,
        statusCode
      );
    }

    const partsRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
      [roomId]
    );
    const participants = partsRes.rows.map((row) => normalizeParticipant(row));
    if (participants.length !== room.participant_count) {
      throw new CapabilityAuthError(
        500,
        "SNAPSHOT_INCOHERENT",
        `Incoherent room snapshot: participant_count (${room.participant_count}) does not match participant roster (${participants.length}).`
      );
    }

    const connectedParticipants = participants.filter(
      (p) =>
        Boolean(p.is_connected) ||
        p.participant_id.toLowerCase() === actor.participant_id.toLowerCase()
    );

    if (connectedParticipants.length < MIN_PARTICIPANTS) {
      throw new RoomCapacityError(
        `Cannot start round: at least ${MIN_PARTICIPANTS} participants required (current: ${connectedParticipants.length}).`,
        "INSUFFICIENT_PARTICIPANTS"
      );
    }
    if (connectedParticipants.length > MAX_PARTICIPANTS) {
      throw new RoomCapacityError(
        `Cannot start round: maximum allowed participants is ${MAX_PARTICIPANTS} (current: ${connectedParticipants.length}).`,
        "ROOM_FULL"
      );
    }

    if (options?.expectedLobbyFilterJson !== undefined) {
      const currentLobbyFilterJson = computeCanonicalLobbyFilterJson(room.deck_filter);
      if (currentLobbyFilterJson !== options.expectedLobbyFilterJson) {
        throw new RoomCapacityError(
          "Room filters changed before starting round. Retry starting with the updated filters.",
          "DECK_FILTER_CONFLICT"
        );
      }
    }

    const maxRoundRes = await client.query(
      "SELECT COALESCE(MAX(round_number), 0) AS max_round FROM rounds WHERE room_id = $1;",
      [roomId]
    );
    const roundNumber = Number(
      (maxRoundRes.rows[0] as { max_round?: number | string } | undefined)?.max_round ?? 0
    ) + 1;

    if (
      options?.expectedRoundNumber !== undefined &&
      roundNumber !== options.expectedRoundNumber
    ) {
      throw new RoomCapacityError(
        `Round sequence changed before start (expected ${options.expectedRoundNumber}, current next ${roundNumber}).`,
        "ROUND_CONFLICT"
      );
    }

    const candidatesInput = options?.candidates;
    if (!Array.isArray(candidatesInput)) {
      throw new DeckEmptyError(
        "Cannot start active round without validated deck candidates."
      );
    }
    assertValidUniqueRoundCandidates(connectedParticipants.length, candidatesInput);

    await client.query(
      "UPDATE room_participants SET last_seen_at = $1, is_connected = true WHERE room_id = $2 AND participant_id = $3;",
      [nowIso, roomId, actor.participant_id]
    );

    const roundId = crypto.randomUUID();

    await client.query(
      "INSERT INTO rounds (id, room_id, round_number, status, started_at) VALUES ($1, $2, $3, 'ACTIVE', $4);",
      [roundId, roomId, roundNumber, nowIso]
    );

    if (connectedParticipants.length > 0) {
      const rpValues: string[] = [];
      const rpParams: unknown[] = [];
      for (const member of connectedParticipants) {
        const base = rpParams.length;
        rpValues.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`);
        rpParams.push(roomId, roundId, member.participant_id, member.role, member.joined_at, nowIso);
      }
      await client.query(
        `INSERT INTO round_participants (room_id, round_id, participant_id, frozen_role, joined_at, frozen_at)
         VALUES ${rpValues.join(", ")};`,
        rpParams
      );
    }

    if (candidatesInput.length > 0) {
      const candValues: string[] = [];
      const candParams: unknown[] = [];
      for (let i = 0; i < candidatesInput.length; i += 1) {
        const c = candidatesInput[i];
        const base = candParams.length;
        candValues.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10})`
        );
        candParams.push(
          crypto.randomUUID(),
          roundId,
          roomId,
          c.movieId,
          i,
          c.title,
          c.posterPath || null,
          c.overview || null,
          c.releaseDate || null,
          c.voteAverage ?? null
        );
      }
      await client.query(
        `INSERT INTO candidates (
          id, round_id, room_id, movie_id, position, title, poster_path, overview, release_date, vote_average
        ) VALUES ${candValues.join(", ")};`,
        candParams
      );
    }

    const freezeVersion = room.state_version + 1;
    const startVersion = room.state_version + 2;
    const newExpiresAt = new Date(
      now.getTime() + room.inactivity_ttl_seconds * 1000
    ).toISOString();

    if (options?.deckFilter) {
      await client.query(
        `UPDATE rooms
         SET status = 'ACTIVE', current_round_id = $1, state_version = $2,
             last_activity_at = $3, expires_at = $4, updated_at = $3,
             deck_filter = $6::jsonb
         WHERE id = $5;`,
        [roundId, startVersion, nowIso, newExpiresAt, roomId, JSON.stringify(options.deckFilter)]
      );
    } else {
      await client.query(
        `UPDATE rooms
         SET status = 'ACTIVE', current_round_id = $1, state_version = $2,
             last_activity_at = $3, expires_at = $4, updated_at = $3
         WHERE id = $5;`,
        [roundId, startVersion, nowIso, newExpiresAt, roomId]
      );
    }

    await client.query(
      `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
       VALUES
         ($1, $2, 'ROSTER_FROZEN', $3, false, 0, false, $4),
         ($1, $5, 'ROUND_STARTED', $6, false, 0, false, $4);`,
      [
        roomId,
        freezeVersion,
        JSON.stringify({
          roundId,
          roundNumber,
          frozenQuorum: connectedParticipants.length,
          frozenParticipantIds: connectedParticipants.map((p) => p.participant_id),
        }),
        nowIso,
        startVersion,
        JSON.stringify({
          roundId,
          roundNumber,
          frozenQuorum: connectedParticipants.length,
          deckSize: candidatesInput.length,
          expectedDeckSize: DECK_SIZE,
          isShortage: candidatesInput.length < DECK_SIZE,
          ...(options?.deckFilter ? { deckFilter: options.deckFilter } : {}),
          ...(options?.deckSeed ? { deckSeed: options.deckSeed } : {}),
        }),
      ]
    );

    const updatedRoomRes = await client.query("SELECT * FROM rooms WHERE id = $1;", [roomId]);
    const roundRes = await client.query("SELECT * FROM rounds WHERE id = $1;", [roundId]);
    const updatedPartsRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
      [roomId]
    );
    const frozenRes = await client.query(
      "SELECT * FROM round_participants WHERE room_id = $1 AND round_id = $2 ORDER BY joined_at ASC, participant_id ASC;",
      [roomId, roundId]
    );
    const candsRes = await client.query(
      "SELECT * FROM candidates WHERE room_id = $1 AND round_id = $2 ORDER BY position ASC;",
      [roomId, roundId]
    );

    return {
      room: normalizeRoom(updatedRoomRes.rows[0]),
      round: normalizeRound(roundRes.rows[0]),
      participants: updatedPartsRes.rows.map((row) => normalizeParticipant(row)),
      frozenParticipants: frozenRes.rows.map((row) => normalizeRoundParticipant(row)),
      candidates: candsRes.rows.map((row) => normalizeCandidate(row)),
    };
  }

  async startLobbyRound(
    roomId: string,
    actorParticipantId: string,
    options: StartLobbyRoundOptions
  ): Promise<StartLobbyRoundResult> {
    return this.withTransaction((client) =>
      this.startLobbyRoundWithClient(client, roomId, actorParticipantId, undefined, options)
    );
  }

  async startLobbyRoundWithTx<T>(
    roomId: string,
    actorParticipantId: string,
    callbacks: {
      options: StartLobbyRoundOptions;
      beforeStartLocked?: (client: Client | PoolClient, room: Room) => Promise<void>;
      afterStart: (client: Client | PoolClient, started: StartLobbyRoundResult) => Promise<T>;
    }
  ): Promise<T> {
    return this.withTransaction(async (client) => {
      const started = await this.startLobbyRoundWithClient(
        client,
        roomId,
        actorParticipantId,
        callbacks.beforeStartLocked,
        callbacks.options
      );
      return callbacks.afterStart(client, started);
    });
  }

  private async hasGuestCapabilitySessionsTable(client: Queryable): Promise<boolean> {
    const res = await client.query(
      "SELECT to_regclass('guest_capability_sessions') IS NOT NULL AS present;"
    );
    return Boolean((res.rows[0] as { present?: boolean } | undefined)?.present);
  }

  private async hasRoundParticipantsTable(client: Queryable): Promise<boolean> {
    const res = await client.query("SELECT to_regclass('round_participants') IS NOT NULL AS present;");
    return Boolean((res.rows[0] as { present?: boolean } | undefined)?.present);
  }

  private async hasVotesOperationIdColumn(client: Queryable): Promise<boolean> {
    const res = await client.query(
      `SELECT EXISTS (
         SELECT 1
         FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = 'votes'
           AND column_name = 'operation_id'
       ) AS present;`
    );
    return Boolean((res.rows[0] as { present?: boolean } | undefined)?.present);
  }

  /**
   * Preserves compatibility ONLY for untouched CINE-012 001-only test harnesses
   * outside production/authority stores when migrations 002, 003, and 004 are all absent.
   */
  private async detectSchemaMigrationStateWithClient(client: Queryable): Promise<{
    hasRoundParticipants: boolean;
    hasVotesOperationId: boolean;
    isLegacy001Only: boolean;
  }> {
    if (this.authoritySchemaVerified) {
      return {
        hasRoundParticipants: true,
        hasVotesOperationId: true,
        isLegacy001Only: false,
      };
    }
    const hasRoundParticipants = await this.hasRoundParticipantsTable(client);
    const hasVotesOperationId = await this.hasVotesOperationIdColumn(client);
    if (hasRoundParticipants && hasVotesOperationId) {
      this.authoritySchemaVerified = true;
    }
    if (
      hasRoundParticipants ||
      hasVotesOperationId ||
      this.enforceMigrationAuthority ||
      process.env.NODE_ENV === "production"
    ) {
      return {
        hasRoundParticipants,
        hasVotesOperationId,
        isLegacy001Only: false,
      };
    }
    const hasGuestSessions = await this.hasGuestCapabilitySessionsTable(client);
    return {
      hasRoundParticipants,
      hasVotesOperationId,
      isLegacy001Only: !hasGuestSessions,
    };
  }

  private assertMigrationAuthorityState(state: {
    hasRoundParticipants: boolean;
    hasVotesOperationId: boolean;
  }): void {
    if (!state.hasRoundParticipants) {
      throw new MissingMigrationSchemaError(
        "Required migration 003 table 'round_participants' is missing."
      );
    }
    if (!state.hasVotesOperationId) {
      throw new MissingMigrationSchemaError(
        "Required migration 004 column 'votes.operation_id' is missing."
      );
    }
  }

  private async resolveEligibleVoterIdsWithClient(
    client: Queryable,
    roomId: string,
    roundId: string,
    isLegacy001Only: boolean
  ): Promise<Set<string>> {
    if (isLegacy001Only) {
      const membersRes = await client.query(
        "SELECT participant_id FROM room_participants WHERE room_id = $1;",
        [roomId]
      );
      return new Set(
        membersRes.rows.map((row) => String((row as { participant_id: string }).participant_id))
      );
    }

    const frozenRes = await client.query(
      "SELECT participant_id FROM round_participants WHERE room_id = $1 AND round_id = $2;",
      [roomId, roundId]
    );
    if (frozenRes.rows.length < MIN_PARTICIPANTS) {
      throw new FrozenRosterMissingError(
        `Frozen voter roster for round ${roundId} has ${frozenRes.rows.length} participant(s); expected at least ${MIN_PARTICIPANTS}.`
      );
    }
    return new Set(
      frozenRes.rows.map((row) => String((row as { participant_id: string }).participant_id))
    );
  }

  /**
   * Reads room, ordered participant roster, frozen round voters, ordered deck candidates, and votes within a single
   * REPEATABLE READ READ ONLY snapshot transaction so stateVersion, roster, frozen quorum, deck, and votes agree.
   */
  async getConsistentSnapshot(roomId: string): Promise<{
    room: Room;
    participants: RoomParticipant[];
    roundParticipants: RoundParticipant[];
    candidates: Candidate[];
    votes: Vote[];
    latestRound: Round | null;
  } | null> {
    return this.withTransaction(async (client) => {
      const roomRes = await client.query("SELECT * FROM rooms WHERE id = $1 LIMIT 1;", [roomId]);
      if (roomRes.rows.length === 0) {
        return null;
      }
      const room = normalizeRoom(roomRes.rows[0]);
      const partRes = await client.query(
        "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
        [roomId]
      );
      const latestRoundRes = await client.query(
        "SELECT * FROM rounds WHERE room_id = $1 ORDER BY round_number DESC LIMIT 1;",
        [roomId]
      );
      const frozenRes = room.current_round_id
        ? await client.query(
            "SELECT * FROM round_participants WHERE room_id = $1 AND round_id = $2 ORDER BY joined_at ASC, participant_id ASC;",
            [roomId, room.current_round_id]
          )
        : { rows: [] };
      const candsRes = room.current_round_id
        ? await client.query(
            "SELECT * FROM candidates WHERE room_id = $1 AND round_id = $2 ORDER BY position ASC;",
            [roomId, room.current_round_id]
          )
        : { rows: [] };
      const votesRes = room.current_round_id
        ? await client.query(
            "SELECT * FROM votes WHERE room_id = $1 AND round_id = $2 ORDER BY created_at ASC;",
            [roomId, room.current_round_id]
          )
        : { rows: [] };
      return {
        room,
        participants: partRes.rows.map((row) => normalizeParticipant(row)),
        roundParticipants: frozenRes.rows.map((row) => normalizeRoundParticipant(row)),
        candidates: candsRes.rows.map((row) => normalizeCandidate(row)),
        votes: votesRes.rows.map((row) => normalizeVote(row)),
        latestRound: latestRoundRes.rows.length > 0 ? normalizeRound(latestRoundRes.rows[0]) : null,
      };
    }, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;");
  }

  /**
   * Starts a voting round: transitions status from LOBBY to ACTIVE with a 20-movie deck.
   */
  async startRound(roomId: string, candidates: CandidateInput[]): Promise<{ round: Round; candidates: Candidate[]; room: Room }> {
    return this.withTransaction(async (client) => {
      const roundId = crypto.randomUUID();
      const now = this.now();
      const nowIso = now.toISOString();

      const roomRes = await client.query("SELECT * FROM rooms WHERE id = $1 FOR UPDATE;", [roomId]);
      if (roomRes.rows.length === 0) {
        throw new RoomNotFoundError(`Room ${roomId} does not exist.`);
      }
      const room = roomRes.rows[0];

      assertValidTransition(room.status, "ACTIVE", "Starting voting round");
      const participantsRes = await client.query(
        "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
        [roomId]
      );
      validateStartRoundPrerequisites(participantsRes.rows.length, candidates.length);

      // Insert Round
      await client.query(
        "INSERT INTO rounds (id, room_id, round_number, status, started_at) VALUES ($1, $2, 1, 'ACTIVE', $3);",
        [roundId, roomId, nowIso]
      );

      const schemaState = await this.detectSchemaMigrationStateWithClient(client);
      if (!schemaState.isLegacy001Only && !schemaState.hasRoundParticipants) {
        throw new MissingMigrationSchemaError(
          "Required migration 003 table 'round_participants' is missing."
        );
      }
      // Freeze voter roster into round_participants when migration 003+ is present
      if (schemaState.hasRoundParticipants) {
        for (const memberRow of participantsRes.rows) {
          const member = normalizeParticipant(memberRow);
          await client.query(
            `INSERT INTO round_participants (room_id, round_id, participant_id, frozen_role, joined_at, frozen_at)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (round_id, participant_id) DO NOTHING;`,
            [roomId, roundId, member.participant_id, member.role, member.joined_at, nowIso]
          );
        }
      }

      // Insert candidates
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        await client.query(
          `INSERT INTO candidates (
            id, round_id, room_id, movie_id, position, title, poster_path, overview, release_date, vote_average
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);`,
          [
            crypto.randomUUID(),
            roundId,
            roomId,
            c.movieId,
            i,
            c.title,
            c.posterPath || null,
            c.overview || null,
            c.releaseDate || null,
            c.voteAverage ?? null,
          ]
        );
      }

      const nextVersion = room.state_version + 1;
      const newExpiresAt = new Date(now.getTime() + room.inactivity_ttl_seconds * 1000).toISOString();

      await client.query(
        `UPDATE rooms
         SET status = 'ACTIVE', current_round_id = $1, state_version = $2,
             last_activity_at = $3, expires_at = $4, updated_at = $3
         WHERE id = $5;`,
        [roundId, nextVersion, nowIso, newExpiresAt, roomId]
      );

      await client.query(
        `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
         VALUES ($1, $2, 'ROUND_STARTED', $3, false, 0, false, $4);`,
        [
          roomId,
          nextVersion,
          JSON.stringify({ roundId, deckSize: candidates.length }),
          nowIso,
        ]
      );

      const updatedRoomRes = await client.query("SELECT * FROM rooms WHERE id = $1;", [roomId]);
      const roundRes = await client.query("SELECT * FROM rounds WHERE id = $1;", [roundId]);
      const candsRes = await client.query("SELECT * FROM candidates WHERE round_id = $1 ORDER BY position ASC;", [roundId]);

      return {
        room: normalizeRoom(updatedRoomRes.rows[0]),
        round: normalizeRound(roundRes.rows[0]),
        candidates: candsRes.rows.map(normalizeCandidate),
      };
    });
  }

  private async recordVoteCoreWithClient(
    client: Client | PoolClient,
    roomId: string,
    roundId: string | null,
    participantId: string,
    candidateId: string,
    movieId: number,
    vote: VoteType,
    options?: RecordVoteOptions,
    beforeVoteLocked?: (client: Client | PoolClient, room: Room) => Promise<void>
  ): Promise<RecordVoteResult> {
    const now = this.now();
    const nowIso = now.toISOString();
    const operationId = normalizeOperationId(options?.operationId, "operationId");

    // Acquire exclusive row lock on the room
    const roomRes = await client.query("SELECT * FROM rooms WHERE id = $1 FOR UPDATE;", [roomId]);
    if (roomRes.rows.length === 0) {
      throw new RoomNotFoundError(`Room ${roomId} does not exist.`);
    }
    const room = normalizeRoom(roomRes.rows[0]);
    if (isRoomRecordExpired(room, now)) {
      throw new RoomExpiredError(`Room '${room.code}' has expired.`);
    }

    if (beforeVoteLocked) {
      await beforeVoteLocked(client, room);
    }

    if (room.status === "EXPIRED") {
      throw new RoomExpiredError(`Room '${room.code}' has expired.`);
    }
    if (room.status === "LOBBY" || !room.current_round_id) {
      if (roundId !== null) {
        const roundRes = await client.query(
          "SELECT status FROM rounds WHERE id = $1 AND room_id = $2 LIMIT 1;",
          [roundId, roomId]
        );
        if (roundRes.rows.length > 0 && roundRes.rows[0].status === "CANCELLED") {
          throw new RoomCapacityError(
            `Round ${roundId} was cancelled after participant reconnect grace expired and returned to lobby.`,
            "ROUND_CANCELLED"
          );
        }
      }
      throw new RoomCapacityError(
        `Cannot record vote: room status is '${room.status}', round has not started.`,
        "ROOM_NOT_ACTIVE"
      );
    }
    if (roundId !== null && room.current_round_id !== roundId) {
      throw new RoundNotFoundError(
        `Round ${roundId} is not the active round for room ${roomId}`
      );
    }
    const targetRoundId = room.current_round_id;

    // 1. Participant must belong to the room
    const partRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 AND participant_id = $2;",
      [roomId, participantId]
    );
    if (partRes.rows.length === 0) {
      throw new ParticipantNotFoundError(
        `Participant ${participantId} is not a member of room ${roomId}`
      );
    }

    const schemaState = await this.detectSchemaMigrationStateWithClient(client);
    if (!schemaState.isLegacy001Only || operationId !== null) {
      this.assertMigrationAuthorityState(schemaState);
    }

    // 2. Participant must belong to the frozen round voter roster
    const eligibleVoterIds = await this.resolveEligibleVoterIdsWithClient(
      client,
      roomId,
      targetRoundId,
      schemaState.isLegacy001Only
    );
    if (!eligibleVoterIds.has(participantId)) {
      throw new VoterNotEligibleError(
        `Participant ${participantId} is not in the frozen voter roster for round ${targetRoundId}.`
      );
    }

    // 3. Check operationId idempotency & parameter conflict
    const supportsOperationId = !schemaState.isLegacy001Only && schemaState.hasVotesOperationId;
    if (operationId !== null && supportsOperationId) {
      const existingByOpRes = await client.query(
        `SELECT * FROM votes
         WHERE round_id = $1 AND participant_id = $2 AND operation_id = $3
         LIMIT 1;`,
        [targetRoundId, participantId, operationId]
      );
      if (existingByOpRes.rows.length > 0) {
        const existingByOp = normalizeVote(existingByOpRes.rows[0]);
        if (
          existingByOp.candidate_id !== candidateId ||
          existingByOp.movie_id !== movieId ||
          existingByOp.vote !== vote
        ) {
          throw new OperationConflictError(
            `operationId '${operationId}' was already used for different vote parameters.`
          );
        }

        await client.query(
          "UPDATE room_participants SET last_seen_at = $1, is_connected = true WHERE room_id = $2 AND participant_id = $3;",
          [nowIso, roomId, participantId]
        );

        const candsRes = await client.query(
          "SELECT * FROM candidates WHERE room_id = $1 AND round_id = $2 ORDER BY position ASC;",
          [roomId, targetRoundId]
        );
        const votesRes = await client.query(
          "SELECT * FROM votes WHERE room_id = $1 AND round_id = $2 ORDER BY created_at ASC;",
          [roomId, targetRoundId]
        );
        const progression = evaluateDeckProgression(
          candsRes.rows.map(normalizeCandidate),
          votesRes.rows.map(normalizeVote),
          eligibleVoterIds
        );

        return {
          vote: existingByOp,
          room,
          isMatched:
            room.status === "MATCHED" &&
            existingByOp.movie_id === room.matched_movie_id,
          isExhausted: room.status === "EXHAUSTED",
          idempotentReplay: true,
          progression,
        };
      }
    }

    // 4. Candidate must belong to this room & active round and match movieId
    const candidateRes = await client.query(
      "SELECT * FROM candidates WHERE id = $1 AND round_id = $2 AND room_id = $3 AND movie_id = $4;",
      [candidateId, targetRoundId, roomId, movieId]
    );
    if (candidateRes.rows.length === 0) {
      throw new CandidateNotFoundError(
        `Candidate ${candidateId} does not match movie ${movieId} in round ${targetRoundId}`
      );
    }

    // 5. Check for existing vote for this participant & candidate/movie (strict immutability + duplicate replay)
    const existingVoteRes = await client.query(
      `SELECT * FROM votes
       WHERE round_id = $1 AND participant_id = $2 AND (candidate_id = $3 OR movie_id = $4)
       LIMIT 1;`,
      [targetRoundId, participantId, candidateId, movieId]
    );
    if (existingVoteRes.rows.length > 0) {
      const existingVote = normalizeVote(existingVoteRes.rows[0]);
      if (existingVote.vote !== vote) {
        throw new ImmutableVoteError(
          `Participant ${participantId} has already voted ${existingVote.vote} on candidate ${candidateId}.`
        );
      }

      await client.query(
        "UPDATE room_participants SET last_seen_at = $1, is_connected = true WHERE room_id = $2 AND participant_id = $3;",
        [nowIso, roomId, participantId]
      );

      const candsRes = await client.query(
        "SELECT * FROM candidates WHERE room_id = $1 AND round_id = $2 ORDER BY position ASC;",
        [roomId, targetRoundId]
      );
      const votesRes = await client.query(
        "SELECT * FROM votes WHERE room_id = $1 AND round_id = $2 ORDER BY created_at ASC;",
        [roomId, targetRoundId]
      );
      const progression = evaluateDeckProgression(
        candsRes.rows.map(normalizeCandidate),
        votesRes.rows.map(normalizeVote),
        eligibleVoterIds
      );

      return {
        vote: existingVote,
        room,
        isMatched:
          room.status === "MATCHED" &&
          existingVote.movie_id === room.matched_movie_id,
        isExhausted: room.status === "EXHAUSTED",
        idempotentReplay: true,
        progression,
      };
    }

    // 6. Reject fresh votes once room reached terminal state or non-ACTIVE state
    if (room.status === "MATCHED") {
      throw new RoomCapacityError(
        `Cannot record vote: room is already MATCHED on movie ${room.matched_movie_id}.`,
        "ROOM_ALREADY_MATCHED"
      );
    }
    if (room.status === "EXHAUSTED") {
      throw new RoomCapacityError(
        "Cannot record vote: round deck is already EXHAUSTED.",
        "ROOM_ALREADY_EXHAUSTED"
      );
    }
    if (room.status !== "ACTIVE") {
      throw new RoomCapacityError(
        `Cannot record vote: room status is '${room.status}', but must be 'ACTIVE'.`,
        "ROOM_NOT_ACTIVE"
      );
    }

    // 6b. Enforce sequential active-candidate progression in migrated/authority mode
    let preCandidates: Candidate[] | null = null;
    let preVotes: Vote[] | null = null;
    if (!schemaState.isLegacy001Only) {
      const preCandsRes = await client.query(
        "SELECT * FROM candidates WHERE room_id = $1 AND round_id = $2 ORDER BY position ASC;",
        [roomId, targetRoundId]
      );
      const preVotesRes = await client.query(
        "SELECT * FROM votes WHERE room_id = $1 AND round_id = $2 ORDER BY created_at ASC;",
        [roomId, targetRoundId]
      );
      preCandidates = preCandsRes.rows.map(normalizeCandidate);
      preVotes = preVotesRes.rows.map(normalizeVote);
      const preProgression = evaluateDeckProgression(
        preCandidates,
        preVotes,
        eligibleVoterIds
      );
      if (
        !preProgression.currentCandidate ||
        preProgression.currentCandidate.id !== candidateId
      ) {
        const candidatePos = Number((candidateRes.rows[0] as { position?: unknown }).position);
        const expectedPos = preProgression.currentCandidate?.position ?? "none";
        throw new CandidateOutOfOrderError(
          `Cannot vote on candidate at position ${candidatePos} while active candidate is position ${expectedPos}.`
        );
      }
    }

    // 7. Insert immutable vote (with savepoint defense-in-depth)
    const voteId = crypto.randomUUID();
    let recordedVote: Vote;
    await client.query("SAVEPOINT sp_insert_vote;");
    try {
      const voteInsertRes = supportsOperationId
        ? await client.query(
            `INSERT INTO votes (id, room_id, round_id, participant_id, candidate_id, movie_id, vote, operation_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING *;`,
            [
              voteId,
              roomId,
              targetRoundId,
              participantId,
              candidateId,
              movieId,
              vote,
              operationId,
              nowIso,
            ]
          )
        : await client.query(
            `INSERT INTO votes (id, room_id, round_id, participant_id, candidate_id, movie_id, vote, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING *;`,
            [voteId, roomId, targetRoundId, participantId, candidateId, movieId, vote, nowIso]
          );
      recordedVote = normalizeVote(voteInsertRes.rows[0]);
      await client.query("RELEASE SAVEPOINT sp_insert_vote;");
    } catch (insertErr: unknown) {
      await client.query("ROLLBACK TO SAVEPOINT sp_insert_vote;");
      await client.query("RELEASE SAVEPOINT sp_insert_vote;");
      const pgCode =
        typeof insertErr === "object" && insertErr !== null && "code" in insertErr
          ? String((insertErr as { code?: unknown }).code)
          : "";
      if (pgCode === "23514" && String(insertErr).includes("VOTE_IMMUTABLE")) {
        throw new ImmutableVoteError();
      }
      throw insertErr;
    }

    // Reuse locked pre-insert candidate/vote snapshots in migrated/authority mode
    // (rooms row is held FOR UPDATE for the entire transaction, and only `recordedVote` was added).
    let allCandidates: Candidate[];
    let allVotes: Vote[];
    if (preCandidates !== null && preVotes !== null) {
      allCandidates = preCandidates;
      allVotes = [...preVotes, recordedVote];
    } else {
      const candsRes = await client.query(
        "SELECT * FROM candidates WHERE room_id = $1 AND round_id = $2 ORDER BY position ASC;",
        [roomId, targetRoundId]
      );
      const votesRes = await client.query(
        "SELECT * FROM votes WHERE room_id = $1 AND round_id = $2 ORDER BY created_at ASC;",
        [roomId, targetRoundId]
      );
      allCandidates = candsRes.rows.map(normalizeCandidate);
      allVotes = votesRes.rows.map(normalizeVote);
    }
    const progression = evaluateDeckProgression(allCandidates, allVotes, eligibleVoterIds);

    const nextVersion = room.state_version + 1;
    const newExpiresAt = new Date(
      now.getTime() + room.inactivity_ttl_seconds * 1000
    ).toISOString();

    await client.query(
      "UPDATE room_participants SET last_seen_at = $1, is_connected = true WHERE room_id = $2 AND participant_id = $3;",
      [nowIso, roomId, participantId]
    );

    if (progression.nextStatus === "MATCHED" && progression.matchedMovieId !== null) {
      assertValidTransition(room.status, "MATCHED", "Unanimous consensus achieved");

      const updatedRoomRes = await client.query(
        `UPDATE rooms
         SET status = 'MATCHED', matched_movie_id = $1, state_version = $2,
             last_activity_at = $3, expires_at = $4, updated_at = $3
         WHERE id = $5
         RETURNING *;`,
        [progression.matchedMovieId, nextVersion, nowIso, newExpiresAt, roomId]
      );

      await client.query(
        `UPDATE rounds SET status = 'COMPLETED', completed_at = $1 WHERE id = $2 AND status = 'ACTIVE';`,
        [nowIso, targetRoundId]
      );

      await client.query(
        `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
         VALUES ($1, $2, 'MATCH_ANNOUNCED', $3, false, 0, false, $4);`,
        [
          roomId,
          nextVersion,
          JSON.stringify({
            movieId: progression.matchedMovieId,
            candidateId: progression.matchedCandidate?.id ?? candidateId,
            roundId: targetRoundId,
            unanimousCount: eligibleVoterIds.size,
          }),
          nowIso,
        ]
      );

      return {
        vote: recordedVote,
        room: normalizeRoom(updatedRoomRes.rows[0]),
        isMatched: true,
        isExhausted: false,
        idempotentReplay: false,
        progression,
      };
    }

    if (progression.nextStatus === "EXHAUSTED") {
      assertValidTransition(room.status, "EXHAUSTED", "All candidates voted without match");

      const updatedRoomRes = await client.query(
        `UPDATE rooms
         SET status = 'EXHAUSTED', state_version = $1, last_activity_at = $2, expires_at = $3, updated_at = $2
         WHERE id = $4
         RETURNING *;`,
        [nextVersion, nowIso, newExpiresAt, roomId]
      );

      await client.query(
        `UPDATE rounds SET status = 'COMPLETED', completed_at = $1 WHERE id = $2 AND status = 'ACTIVE';`,
        [nowIso, targetRoundId]
      );

      await client.query(
        `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
         VALUES ($1, $2, 'DECK_EXHAUSTED', $3, false, 0, false, $4);`,
        [
          roomId,
          nextVersion,
          JSON.stringify({
            roundId: targetRoundId,
            totalVotes: allVotes.length,
            deckSize: allCandidates.length,
          }),
          nowIso,
        ]
      );

      return {
        vote: recordedVote,
        room: normalizeRoom(updatedRoomRes.rows[0]),
        isMatched: false,
        isExhausted: true,
        idempotentReplay: false,
        progression,
      };
    }

    // Normal progression: strict vote confidentiality in public outbox broadcast (only participantId)
    const updatedRoomRes = await client.query(
      `UPDATE rooms
       SET state_version = $1, last_activity_at = $2, expires_at = $3, updated_at = $2
       WHERE id = $4
       RETURNING *;`,
      [nextVersion, nowIso, newExpiresAt, roomId]
    );

    await client.query(
      `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
       VALUES ($1, $2, 'VOTE_RECORDED', $3, false, 0, false, $4);`,
      [roomId, nextVersion, JSON.stringify({ participantId }), nowIso]
    );

    return {
      vote: recordedVote,
      room: normalizeRoom(updatedRoomRes.rows[0]),
      isMatched: false,
      isExhausted: false,
      idempotentReplay: false,
      progression,
    };
  }

  /**
   * Records a vote for a candidate in an active round against frozen round_participants.
   * Enforces referential integrity and strict serial consistency under exclusive room lock (SELECT ... FOR UPDATE).
   */
  async recordVote(
    roomId: string,
    roundId: string,
    participantId: string,
    candidateId: string,
    movieId: number,
    vote: VoteType,
    options?: RecordVoteOptions
  ): Promise<RecordVoteResult> {
    return this.withTransaction((client) =>
      this.recordVoteCoreWithClient(
        client,
        roomId,
        roundId,
        participantId,
        candidateId,
        movieId,
        vote,
        options
      )
    );
  }

  async recordVoteWithTx<T>(
    roomId: string,
    roundId: string | null,
    participantId: string,
    candidateId: string,
    movieId: number,
    vote: VoteType,
    callbacks: {
      options?: RecordVoteOptions;
      beforeVoteLocked?: (client: Client | PoolClient, room: Room) => Promise<void>;
      afterVote: (client: Client | PoolClient, result: RecordVoteResult) => Promise<T>;
    }
  ): Promise<T> {
    return this.withTransaction(async (client) => {
      const result = await this.recordVoteCoreWithClient(
        client,
        roomId,
        roundId,
        participantId,
        candidateId,
        movieId,
        vote,
        callbacks.options,
        callbacks.beforeVoteLocked
      );
      return callbacks.afterVote(client, result);
    });
  }

  async getRoomById(roomId: string): Promise<Room | null> {
    return this.withClient(async (client) => {
      const res = await client.query("SELECT * FROM rooms WHERE id = $1 LIMIT 1;", [roomId]);
      if (res.rows.length === 0) return null;
      return normalizeRoom(res.rows[0]);
    });
  }

  async getParticipant(roomId: string, participantId: string): Promise<RoomParticipant | null> {
    return this.withClient(async (client) => {
      const res = await client.query(
        "SELECT * FROM room_participants WHERE room_id = $1 AND participant_id = $2 LIMIT 1;",
        [roomId, participantId]
      );
      if (res.rows.length === 0) return null;
      return normalizeParticipant(res.rows[0]);
    });
  }

  async getParticipantsByRoom(roomId: string): Promise<RoomParticipant[]> {
    return this.withClient(async (client) => {
      const res = await client.query(
        "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
        [roomId]
      );
      return res.rows.map((row) => normalizeParticipant(row));
    });
  }

  async getRoundParticipants(roomId: string, roundId: string): Promise<RoundParticipant[]> {
    return this.withClient(async (client) => {
      const res = await client.query(
        "SELECT * FROM round_participants WHERE room_id = $1 AND round_id = $2 ORDER BY joined_at ASC, participant_id ASC;",
        [roomId, roundId]
      );
      return res.rows.map((row) => normalizeRoundParticipant(row));
    });
  }

  async getRoundById(roundId: string): Promise<Round | null> {
    return this.withClient(async (client) => {
      const res = await client.query("SELECT * FROM rounds WHERE id = $1 LIMIT 1;", [roundId]);
      if (res.rows.length === 0) return null;
      return normalizeRound(res.rows[0]);
    });
  }

  async getCandidatesByRound(roundId: string): Promise<Candidate[]> {
    return this.withClient(async (client) => {
      const res = await client.query(
        "SELECT * FROM candidates WHERE round_id = $1 ORDER BY position ASC;",
        [roundId]
      );
      return res.rows.map(normalizeCandidate);
    });
  }

  async getVotesByRound(roundId: string): Promise<Vote[]> {
    return this.withClient(async (client) => {
      const res = await client.query("SELECT * FROM votes WHERE round_id = $1 ORDER BY created_at ASC;", [roundId]);
      return res.rows.map(normalizeVote);
    });
  }

  async getRoomEvents(roomId: string): Promise<RoomEvent[]> {
    return this.withClient(async (client) => {
      const res = await client.query(
        "SELECT * FROM room_events WHERE room_id = $1 ORDER BY version ASC;",
        [roomId]
      );
      return res.rows.map(normalizeRoomEvent);
    });
  }

  async getLatestRound(roomId: string): Promise<Round | null> {
    return this.withClient(async (client) => {
      const res = await client.query(
        "SELECT * FROM rounds WHERE room_id = $1 ORDER BY round_number DESC LIMIT 1;",
        [roomId]
      );
      if (res.rows.length === 0) return null;
      return normalizeRound(res.rows[0]);
    });
  }

  async getNextRoundNumber(roomId: string): Promise<number> {
    return this.withClient(async (client) => {
      const res = await client.query(
        "SELECT COALESCE(MAX(round_number), 0) AS max_round FROM rounds WHERE room_id = $1;",
        [roomId]
      );
      return (
        Number((res.rows[0] as { max_round?: number | string } | undefined)?.max_round ?? 0) + 1
      );
    });
  }

  async findActiveRooms(): Promise<Room[]> {
    return this.withClient(async (client) => {
      const res = await client.query("SELECT * FROM rooms WHERE status <> 'EXPIRED';");
      return res.rows.map((row) => normalizeRoom(row));
    });
  }

  async expireRoom(roomId: string, expectedVersion: number, expiredAt: string): Promise<boolean> {
    return this.withTransaction(async (client) => {
      const roomRes = await client.query("SELECT * FROM rooms WHERE id = $1 FOR UPDATE;", [roomId]);
      if (roomRes.rows.length === 0) {
        return false;
      }
      const room = normalizeRoom(roomRes.rows[0]);
      if (room.status === "EXPIRED") {
        return false;
      }
      if (room.state_version !== expectedVersion) {
        return false;
      }

      const nowTime = new Date(expiredAt).getTime();
      const lastActivityTime = new Date(room.last_activity_at).getTime();
      const ttlMs = (room.inactivity_ttl_seconds || DEFAULT_INACTIVITY_TTL_SECONDS) * 1000;
      if (nowTime < lastActivityTime + ttlMs) {
        return false;
      }

      assertValidTransition(room.status, "EXPIRED", "Room expired due to inactivity");
      const nextVersion = room.state_version + 1;

      await client.query(
        `UPDATE rounds
         SET status = 'CANCELLED', completed_at = COALESCE(completed_at, $1::timestamptz)
         WHERE room_id = $2 AND status = 'ACTIVE';`,
        [expiredAt, roomId]
      );

      const nextExpiresAt =
        new Date(room.expires_at).getTime() <= nowTime ? room.expires_at : expiredAt;

      const updateRes = await client.query(
        `UPDATE rooms
         SET status = 'EXPIRED', current_round_id = NULL, state_version = $1,
             expires_at = $2::timestamptz, updated_at = $3::timestamptz
         WHERE id = $4 AND state_version = $5 AND status <> 'EXPIRED'
         RETURNING id;`,
        [nextVersion, nextExpiresAt, expiredAt, roomId, expectedVersion]
      );
      if (updateRes.rows.length === 0) {
        return false;
      }

      await client.query(
        `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
         VALUES ($1, $2, 'ROOM_EXPIRED', $3, false, 0, false, $4::timestamptz);`,
        [
          roomId,
          nextVersion,
          JSON.stringify({
            expiredAt,
            reason: "INACTIVITY_TTL_EXPIRED",
            previousStatus: room.status,
          }),
          expiredAt,
        ]
      );
      return true;
    });
  }

  async purgeExpiredRooms(
    retentionBeforeIso: string,
    options?: { roomIds?: readonly string[] }
  ): Promise<string[]> {
    const scopedIds = options?.roomIds
      ? Array.from(new Set(options.roomIds.map((id) => id.trim().toLowerCase()).filter(Boolean)))
      : null;
    if (scopedIds && scopedIds.length === 0) {
      return [];
    }

    return this.withTransaction(async (client) => {
      const scopeClause = scopedIds ? " AND LOWER(id::text) = ANY($2::text[])" : "";
      const params: unknown[] = scopedIds ? [retentionBeforeIso, scopedIds] : [retentionBeforeIso];
      const deletedRes = await client.query(
        `DELETE FROM rooms
         WHERE id IN (
           SELECT id FROM rooms
           WHERE status = 'EXPIRED'
             AND expires_at <= $1::timestamptz
             AND expires_at <= CURRENT_TIMESTAMP${scopeClause}
           FOR UPDATE SKIP LOCKED
         )
         RETURNING id;`,
        params
      );
      return deletedRes.rows.map((row) => String(row.id));
    });
  }

  async sweepRoomGraceTimeouts(
    roomId: string,
    options?: {
      nowIso?: string;
      graceSeconds?: number;
      heartbeatStaleSeconds?: number;
    }
  ): Promise<GraceRoomSweepOutcome> {
    return this.withTransaction(async (client) => {
      const now = options?.nowIso ? new Date(options.nowIso) : this.now();
      const nowIso = now.toISOString();

      const roomRes = await client.query("SELECT * FROM rooms WHERE id = $1 FOR UPDATE;", [roomId]);
      if (roomRes.rows.length === 0) {
        return {
          roomId,
          changed: false,
          hostTransferred: false,
          roundCancelled: false,
          nextHostParticipantId: null,
          timedOutParticipantIds: [],
        };
      }
      const room = normalizeRoom(roomRes.rows[0]);

      const partsRes = await client.query(
        "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
        [roomId]
      );
      const participants = partsRes.rows.map((row) => normalizeParticipant(row));
      const schemaState = await this.detectSchemaMigrationStateWithClient(client);
      const eligibleVoterIds =
        room.status === "ACTIVE" && room.current_round_id
          ? await this.resolveEligibleVoterIdsWithClient(
              client,
              roomId,
              room.current_round_id,
              schemaState.isLegacy001Only
            )
          : null;

      const plan = evaluateGraceTimeoutPlan({
        room,
        participants,
        eligibleVoterIds,
        now,
        graceSeconds: options?.graceSeconds,
        heartbeatStaleSeconds: options?.heartbeatStaleSeconds,
      });

      if (!plan.changed) {
        return {
          roomId,
          changed: false,
          hostTransferred: false,
          roundCancelled: false,
          nextHostParticipantId: null,
          timedOutParticipantIds: plan.timedOutParticipantIds,
        };
      }

      for (const staleId of plan.staleConnectedParticipantIds) {
        await client.query(
          "UPDATE room_participants SET is_connected = false, last_seen_at = $1::timestamptz WHERE room_id = $2 AND participant_id = $3;",
          [plan.staleDisconnectTimestamps[staleId]!, roomId, staleId]
        );
      }

      if (plan.nextHost) {
        if (plan.previousHostParticipantId) {
          await client.query(
            "UPDATE room_participants SET role = 'MEMBER' WHERE room_id = $1 AND participant_id = $2;",
            [roomId, plan.previousHostParticipantId]
          );
        }
        await client.query(
          "UPDATE room_participants SET role = 'HOST' WHERE room_id = $1 AND participant_id = $2;",
          [roomId, plan.nextHost.participant_id]
        );
      }

      if (plan.cancelRound && plan.cancelledRoundId) {
        await client.query(
          "UPDATE rounds SET status = 'CANCELLED', completed_at = $1::timestamptz WHERE id = $2 AND room_id = $3 AND status = 'ACTIVE';",
          [nowIso, plan.cancelledRoundId, roomId]
        );
      }

      const nextHostId = plan.nextHost ? plan.nextHost.participant_id : room.host_participant_id;
      const nextCurrentRoundId = plan.cancelRound ? null : room.current_round_id;
      await client.query(
        `UPDATE rooms
         SET status = $1, host_participant_id = $2, current_round_id = $3,
             state_version = $4, updated_at = $5::timestamptz
         WHERE id = $6;`,
        [
          plan.nextRoomStatus,
          nextHostId,
          nextCurrentRoundId,
          plan.nextStateVersion,
          nowIso,
          roomId,
        ]
      );

      for (const evt of plan.events) {
        await client.query(
          `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
           VALUES ($1, $2, $3, $4, false, 0, false, $5::timestamptz);`,
          [roomId, evt.version, evt.eventType, JSON.stringify(evt.payload), nowIso]
        );
      }

      return {
        roomId,
        changed: true,
        hostTransferred: Boolean(plan.nextHost),
        roundCancelled: plan.cancelRound,
        nextHostParticipantId: plan.nextHost?.participant_id ?? null,
        timedOutParticipantIds: plan.timedOutParticipantIds,
      };
    });
  }

  private async updateParticipantPresenceWithClient(
    client: Client | PoolClient,
    roomId: string,
    participantId: string,
    connected: boolean,
    beforePresenceLocked?: (client: Client | PoolClient, room: Room) => Promise<void>
  ): Promise<UpdatePresenceResult> {
    const now = this.now();
    const nowIso = now.toISOString();

    const roomRes = await client.query("SELECT * FROM rooms WHERE id = $1 FOR UPDATE;", [roomId]);
    if (roomRes.rows.length === 0) {
      throw new RoomNotFoundError(`Room ${roomId} does not exist.`);
    }
    const room = normalizeRoom(roomRes.rows[0]);
    if (isRoomRecordExpired(room, now)) {
      throw new RoomExpiredError(`Room '${room.code}' has expired.`);
    }

    if (beforePresenceLocked) {
      await beforePresenceLocked(client, room);
    }

    const partRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 AND participant_id = $2;",
      [roomId, participantId]
    );
    if (partRes.rows.length === 0) {
      throw new CapabilityAuthError(
        403,
        "PARTICIPANT_NOT_IN_ROOM",
        "Guest is not a member of this room."
      );
    }
    const participant = normalizeParticipant(partRes.rows[0]);
    const wasConnected = Boolean(participant.is_connected);

    await client.query(
      "UPDATE room_participants SET is_connected = $1, last_seen_at = $2::timestamptz WHERE room_id = $3 AND participant_id = $4;",
      [connected, nowIso, roomId, participantId]
    );

    if (wasConnected !== connected && (room.status === "LOBBY" || room.status === "ACTIVE")) {
      const nextVersion = room.state_version + 1;
      if (connected) {
        const newExpiresAt = new Date(
          now.getTime() + room.inactivity_ttl_seconds * 1000
        ).toISOString();
        await client.query(
          `UPDATE rooms
           SET state_version = $1, last_activity_at = $2::timestamptz,
               expires_at = $3::timestamptz, updated_at = $2::timestamptz
           WHERE id = $4;`,
          [nextVersion, nowIso, newExpiresAt, roomId]
        );
        await client.query(
          `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
           VALUES ($1, $2, 'PARTICIPANT_RECONNECTED', $3, false, 0, false, $4::timestamptz);`,
          [roomId, nextVersion, JSON.stringify({ participantId }), nowIso]
        );
      } else {
        const graceExpiresAt = calculateGraceExpiryTimestamp(
          now,
          DEFAULT_RECONNECT_GRACE_SECONDS
        ).toISOString();
        await client.query(
          `UPDATE rooms SET state_version = $1, updated_at = $2::timestamptz WHERE id = $3;`,
          [nextVersion, nowIso, roomId]
        );
        await client.query(
          `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
           VALUES ($1, $2, 'PARTICIPANT_DISCONNECTED', $3, false, 0, false, $4::timestamptz);`,
          [
            roomId,
            nextVersion,
            JSON.stringify({
              participantId,
              reason: "CLIENT_DISCONNECT",
              graceSeconds: DEFAULT_RECONNECT_GRACE_SECONDS,
              graceExpiresAt,
            }),
            nowIso,
          ]
        );
      }
    } else if (connected && room.status !== "EXPIRED") {
      const newExpiresAt = new Date(
        now.getTime() + room.inactivity_ttl_seconds * 1000
      ).toISOString();
      await client.query(
        `UPDATE rooms
         SET last_activity_at = $1::timestamptz, expires_at = $2::timestamptz, updated_at = $1::timestamptz
         WHERE id = $3;`,
        [nowIso, newExpiresAt, roomId]
      );
    }

    const updatedRoomRes = await client.query("SELECT * FROM rooms WHERE id = $1;", [roomId]);
    const updatedPartsRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
      [roomId]
    );
    const updatedParticipants = updatedPartsRes.rows.map((row) => normalizeParticipant(row));
    const updatedSelf = updatedParticipants.find(
      (p) => p.participant_id.toLowerCase() === participantId.toLowerCase()
    )!;

    return {
      room: normalizeRoom(updatedRoomRes.rows[0]),
      participants: updatedParticipants,
      participant: updatedSelf,
      changed: wasConnected !== connected,
    };
  }

  async updateParticipantPresence(
    roomId: string,
    participantId: string,
    connected: boolean
  ): Promise<UpdatePresenceResult> {
    return this.withTransaction((client) =>
      this.updateParticipantPresenceWithClient(client, roomId, participantId, connected)
    );
  }

  async updateParticipantPresenceInTransaction<T>(
    roomId: string,
    participantId: string,
    connected: boolean,
    callbacks: {
      beforePresenceLocked?: (client: Client | PoolClient, room: Room) => Promise<void>;
      afterPresence: (client: Client | PoolClient, updated: UpdatePresenceResult) => Promise<T>;
    }
  ): Promise<T> {
    return this.withTransaction(async (client) => {
      const updated = await this.updateParticipantPresenceWithClient(
        client,
        roomId,
        participantId,
        connected,
        callbacks.beforePresenceLocked
      );
      return callbacks.afterPresence(client, updated);
    });
  }

  private async findReplayRetryEventWithClient(
    client: Client | PoolClient,
    roomId: string,
    operationId: string
  ): Promise<{ event_type: string; payload: Record<string, unknown> } | null> {
    const res = await client.query(
      `SELECT event_type, payload FROM room_events
       WHERE room_id = $1 AND event_type IN ('ROUND_RETRY_LOBBY', 'ROUND_STARTED')
       ORDER BY version DESC;`,
      [roomId]
    );
    for (const row of res.rows) {
      try {
        const parsed =
          typeof row.payload === "string"
            ? JSON.parse(row.payload)
            : (row.payload as Record<string, unknown> | null);
        if (parsed && typeof parsed === "object" && parsed.operationId === operationId) {
          return {
            event_type: String(row.event_type),
            payload: parsed as Record<string, unknown>,
          };
        }
      } catch {
        // ignore malformed event payload
      }
    }
    return null;
  }

  private async retryExhaustedRoundWithClient(
    client: Client | PoolClient,
    roomId: string,
    actorParticipantId: string,
    options: RetryRoundOptions = {},
    beforeRetryLocked?: (client: Client | PoolClient, room: Room) => Promise<void>
  ): Promise<RetryRoundResult> {
    const now = this.now();
    const nowIso = now.toISOString();
    const operationId = normalizeOperationId(options.operationId, "operationId");

    const roomRes = await client.query("SELECT * FROM rooms WHERE id = $1 FOR UPDATE;", [roomId]);
    if (roomRes.rows.length === 0) {
      throw new RoomNotFoundError(`Room ${roomId} does not exist.`);
    }
    const room = normalizeRoom(roomRes.rows[0]);
    if (isRoomRecordExpired(room, now)) {
      throw new RoomExpiredError(`Room '${room.code}' has expired.`);
    }

    if (beforeRetryLocked) {
      await beforeRetryLocked(client, room);
    }

    const actorRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 AND participant_id = $2;",
      [roomId, actorParticipantId]
    );
    if (actorRes.rows.length === 0) {
      throw new CapabilityAuthError(
        403,
        "PARTICIPANT_NOT_IN_ROOM",
        "Guest is not a member of this room."
      );
    }
    const actor = normalizeParticipant(actorRes.rows[0]);
    const authoritativeIsHost =
      actor.role === "HOST" &&
      room.host_participant_id?.toLowerCase() === actor.participant_id.toLowerCase();
    if (!authoritativeIsHost) {
      throw new CapabilityAuthError(
        403,
        "HOST_ONLY_ACTION",
        "Only the room host can perform this action."
      );
    }

    const startRound = Boolean(options.startRound);

    if (operationId !== null) {
      const prior = await this.findReplayRetryEventWithClient(client, roomId, operationId);
      if (prior) {
        const priorStart = prior.event_type === "ROUND_STARTED";
        const expectedFilterJson = options.deckFilter
          ? canonicalSerializeDeckFilter(options.deckFilter)
          : null;
        const priorFilterJson =
          prior.payload.deckFilter && typeof prior.payload.deckFilter === "object"
            ? canonicalSerializeDeckFilter(prior.payload.deckFilter as CanonicalRoomDeckFilter)
            : null;
        if (priorStart !== startRound || priorFilterJson !== expectedFilterJson) {
          throw new OperationConflictError(
            `operationId '${operationId}' was already used for a different retry configuration.`
          );
        }

        const partsRes = await client.query(
          "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
          [roomId]
        );
        const participants = partsRes.rows.map((row) => normalizeParticipant(row));
        if (!room.current_round_id) {
          return {
            room,
            participants,
            round: null,
            frozenParticipants: [],
            candidates: [],
            idempotentReplay: true,
          };
        }

        const roundRes = await client.query("SELECT * FROM rounds WHERE id = $1 LIMIT 1;", [
          room.current_round_id,
        ]);
        const frozenRes = await client.query(
          "SELECT * FROM round_participants WHERE room_id = $1 AND round_id = $2 ORDER BY joined_at ASC, participant_id ASC;",
          [roomId, room.current_round_id]
        );
        const candsRes = await client.query(
          "SELECT * FROM candidates WHERE room_id = $1 AND round_id = $2 ORDER BY position ASC;",
          [roomId, room.current_round_id]
        );
        return {
          room,
          participants,
          round: roundRes.rows.length > 0 ? normalizeRound(roundRes.rows[0]) : null,
          frozenParticipants: frozenRes.rows.map(normalizeRoundParticipant),
          candidates: candsRes.rows.map(normalizeCandidate),
          idempotentReplay: true,
        };
      }
    }

    if (room.status !== "EXHAUSTED") {
      throw new RoomNotExhaustedError(
        `Cannot retry room: room status is '${room.status}', but must be 'EXHAUSTED'.`
      );
    }

    if (
      options.expectedRoundId !== undefined &&
      options.expectedRoundId !== room.current_round_id
    ) {
      throw new RoomCapacityError(
        "Exhausted round changed before retry could execute.",
        "ROUND_CONFLICT"
      );
    }

    const resolvedDeckFilter = options.deckFilter ?? resolveEffectiveRoomDeckFilter(room.deck_filter);
    const serializedFilter = JSON.stringify(resolvedDeckFilter);
    const newExpiresAt = new Date(
      now.getTime() + room.inactivity_ttl_seconds * 1000
    ).toISOString();

    await client.query(
      "UPDATE room_participants SET last_seen_at = $1::timestamptz, is_connected = true WHERE room_id = $2 AND participant_id = $3;",
      [nowIso, roomId, actor.participant_id]
    );

    if (!startRound) {
      assertValidTransition(room.status, "LOBBY", "Returning exhausted room to lobby for retry");
      const nextVersion = room.state_version + 1;
      const previousRoundId = room.current_round_id;

      await client.query(
        `UPDATE rooms
         SET status = 'LOBBY', current_round_id = NULL, matched_movie_id = NULL,
             state_version = $1, deck_filter = $2::jsonb,
             last_activity_at = $3::timestamptz, expires_at = $4::timestamptz, updated_at = $3::timestamptz
         WHERE id = $5;`,
        [nextVersion, serializedFilter, nowIso, newExpiresAt, roomId]
      );

      await client.query(
        `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
         VALUES ($1, $2, 'ROUND_RETRY_LOBBY', $3, false, 0, false, $4::timestamptz);`,
        [
          roomId,
          nextVersion,
          JSON.stringify({
            previousRoundId,
            ...(options.deckFilter ? { deckFilter: resolvedDeckFilter } : {}),
            ...(operationId ? { operationId } : {}),
          }),
          nowIso,
        ]
      );

      const updatedRoomRes = await client.query("SELECT * FROM rooms WHERE id = $1;", [roomId]);
      const updatedPartsRes = await client.query(
        "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
        [roomId]
      );
      return {
        room: normalizeRoom(updatedRoomRes.rows[0]),
        participants: updatedPartsRes.rows.map((row) => normalizeParticipant(row)),
        round: null,
        frozenParticipants: [],
        candidates: [],
        idempotentReplay: false,
      };
    }

    assertValidTransition(room.status, "ACTIVE", "Retrying exhausted room directly with new deck");
    const partsRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
      [roomId]
    );
    const participants = partsRes.rows.map((row) => normalizeParticipant(row));
    if (participants.length !== room.participant_count) {
      throw new CapabilityAuthError(
        500,
        "SNAPSHOT_INCOHERENT",
        `Incoherent room snapshot: participant_count (${room.participant_count}) does not match participant roster (${participants.length}).`
      );
    }

    const connectedParticipants = participants.filter((p) => Boolean(p.is_connected));
    if (connectedParticipants.length < MIN_PARTICIPANTS) {
      throw new RoomCapacityError(
        `Cannot start round: at least ${MIN_PARTICIPANTS} participants required (current: ${connectedParticipants.length}).`,
        "INSUFFICIENT_PARTICIPANTS"
      );
    }
    if (connectedParticipants.length > MAX_PARTICIPANTS) {
      throw new RoomCapacityError(
        `Cannot start round: maximum allowed participants is ${MAX_PARTICIPANTS} (current: ${connectedParticipants.length}).`,
        "ROOM_FULL"
      );
    }

    const candidatesInput = options.candidates;
    if (!Array.isArray(candidatesInput)) {
      throw new DeckEmptyError(
        "Cannot start active round without validated deck candidates."
      );
    }
    assertValidUniqueRoundCandidates(connectedParticipants.length, candidatesInput);

    const maxRoundRes = await client.query(
      "SELECT COALESCE(MAX(round_number), 0) AS max_round FROM rounds WHERE room_id = $1;",
      [roomId]
    );
    const roundNumber =
      Number((maxRoundRes.rows[0] as { max_round?: number | string } | undefined)?.max_round ?? 0) +
      1;
    if (
      options.expectedRoundNumber !== undefined &&
      roundNumber !== options.expectedRoundNumber
    ) {
      throw new RoomCapacityError(
        `Round sequence changed before retry (expected ${options.expectedRoundNumber}, current next ${roundNumber}).`,
        "ROUND_CONFLICT"
      );
    }

    const previousRoundId = room.current_round_id;
    const roundId = crypto.randomUUID();
    await client.query(
      "INSERT INTO rounds (id, room_id, round_number, status, started_at) VALUES ($1, $2, $3, 'ACTIVE', $4::timestamptz);",
      [roundId, roomId, roundNumber, nowIso]
    );

    if (connectedParticipants.length > 0) {
      const rpValues: string[] = [];
      const rpParams: unknown[] = [];
      for (const member of connectedParticipants) {
        const base = rpParams.length;
        rpValues.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::timestamptz, $${base + 6}::timestamptz)`
        );
        rpParams.push(roomId, roundId, member.participant_id, member.role, member.joined_at, nowIso);
      }
      await client.query(
        `INSERT INTO round_participants (room_id, round_id, participant_id, frozen_role, joined_at, frozen_at)
         VALUES ${rpValues.join(", ")};`,
        rpParams
      );
    }

    if (candidatesInput.length > 0) {
      const candValues: string[] = [];
      const candParams: unknown[] = [];
      for (let i = 0; i < candidatesInput.length; i += 1) {
        const c = candidatesInput[i];
        const base = candParams.length;
        candValues.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10})`
        );
        candParams.push(
          crypto.randomUUID(),
          roundId,
          roomId,
          c.movieId,
          i,
          c.title,
          c.posterPath || null,
          c.overview || null,
          c.releaseDate || null,
          c.voteAverage ?? null
        );
      }
      await client.query(
        `INSERT INTO candidates (
          id, round_id, room_id, movie_id, position, title, poster_path, overview, release_date, vote_average
        ) VALUES ${candValues.join(", ")};`,
        candParams
      );
    }

    const freezeVersion = room.state_version + 1;
    const startVersion = room.state_version + 2;
    await client.query(
      `UPDATE rooms
       SET status = 'ACTIVE', current_round_id = $1, matched_movie_id = NULL,
           state_version = $2, deck_filter = $3::jsonb,
           last_activity_at = $4::timestamptz, expires_at = $5::timestamptz, updated_at = $4::timestamptz
       WHERE id = $6;`,
      [roundId, startVersion, serializedFilter, nowIso, newExpiresAt, roomId]
    );

    await client.query(
      `INSERT INTO room_events (room_id, version, event_type, payload, dispatched, retry_count, poison, created_at)
       VALUES
         ($1, $2, 'ROSTER_FROZEN', $3, false, 0, false, $4::timestamptz),
         ($1, $5, 'ROUND_STARTED', $6, false, 0, false, $4::timestamptz);`,
      [
        roomId,
        freezeVersion,
        JSON.stringify({
          roundId,
          roundNumber,
          frozenQuorum: connectedParticipants.length,
          frozenParticipantIds: connectedParticipants.map((p) => p.participant_id),
        }),
        nowIso,
        startVersion,
        JSON.stringify({
          roundId,
          roundNumber,
          previousRoundId,
          retryFromExhausted: true,
          frozenQuorum: connectedParticipants.length,
          deckSize: candidatesInput.length,
          expectedDeckSize: DECK_SIZE,
          isShortage: candidatesInput.length < DECK_SIZE,
          ...(options.deckFilter ? { deckFilter: resolvedDeckFilter } : {}),
          ...(options.deckSeed ? { deckSeed: options.deckSeed } : {}),
          ...(operationId ? { operationId } : {}),
        }),
      ]
    );

    const updatedRoomRes = await client.query("SELECT * FROM rooms WHERE id = $1;", [roomId]);
    const updatedPartsRes = await client.query(
      "SELECT * FROM room_participants WHERE room_id = $1 ORDER BY joined_at ASC, participant_id ASC;",
      [roomId]
    );
    const updatedRoundRes = await client.query("SELECT * FROM rounds WHERE id = $1 LIMIT 1;", [
      roundId,
    ]);
    const updatedFrozenRes = await client.query(
      "SELECT * FROM round_participants WHERE room_id = $1 AND round_id = $2 ORDER BY joined_at ASC, participant_id ASC;",
      [roomId, roundId]
    );
    const updatedCandsRes = await client.query(
      "SELECT * FROM candidates WHERE room_id = $1 AND round_id = $2 ORDER BY position ASC;",
      [roomId, roundId]
    );

    return {
      room: normalizeRoom(updatedRoomRes.rows[0]),
      participants: updatedPartsRes.rows.map((row) => normalizeParticipant(row)),
      round: normalizeRound(updatedRoundRes.rows[0]),
      frozenParticipants: updatedFrozenRes.rows.map(normalizeRoundParticipant),
      candidates: updatedCandsRes.rows.map(normalizeCandidate),
      idempotentReplay: false,
    };
  }

  async retryExhaustedRound(
    roomId: string,
    actorParticipantId: string,
    options?: RetryRoundOptions
  ): Promise<RetryRoundResult> {
    return this.withTransaction((client) =>
      this.retryExhaustedRoundWithClient(client, roomId, actorParticipantId, options)
    );
  }

  async retryExhaustedRoundInTransaction<T>(
    roomId: string,
    actorParticipantId: string,
    callbacks: {
      options: RetryRoundOptions;
      beforeRetryLocked?: (client: Client | PoolClient, room: Room) => Promise<void>;
      afterRetry: (client: Client | PoolClient, retried: RetryRoundResult) => Promise<T>;
    }
  ): Promise<T> {
    return this.withTransaction(async (client) => {
      const retried = await this.retryExhaustedRoundWithClient(
        client,
        roomId,
        actorParticipantId,
        callbacks.options,
        callbacks.beforeRetryLocked
      );
      return callbacks.afterRetry(client, retried);
    });
  }
}
