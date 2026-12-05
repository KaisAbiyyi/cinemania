import { describe, expect, it } from "vitest";
import type { Client } from "pg";
import { PostgresRoomRepository } from "@/lib/server/room/postgresRoomRepository";
import type { CandidateInput } from "@/lib/server/room/roomRepository";

interface RecordedQuery {
  text: string;
  params: unknown[];
}

function makeCandidates(count: number): CandidateInput[] {
  return Array.from({ length: count }, (_, idx) => ({
    movieId: 1000 + idx,
    title: `Movie ${idx + 1}`,
    posterPath: `/poster_${idx}.jpg`,
    overview: `Overview ${idx + 1}`,
    releaseDate: "2024-01-01",
    voteAverage: 7.5,
  }));
}

describe("CINE-027 PostgresRoomRepository SQL round-trip batching", () => {
  it("batches round_participants, 20 candidates, and 2 room_events into single parameterized inserts on startLobbyRound", async () => {
    const nowIso = "2026-12-05T03:00:00.000Z";
    const expiresIso = "2026-12-05T04:00:00.000Z";
    const roomId = "room-1";
    const hostId = "p-host";
    const guestId = "p-guest";
    const recorded: RecordedQuery[] = [];
    let insertedRoundId = "";
    const insertedCandidates: Array<Record<string, unknown>> = [];
    const insertedFrozen: Array<Record<string, unknown>> = [];

    const fakeClient = {
      async query(text: string, params: unknown[] = []) {
        recorded.push({ text, params });
        const sql = text.replace(/\s+/g, " ").trim();

        if (sql === "BEGIN;" || sql === "COMMIT;" || sql === "ROLLBACK;") {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("to_regclass('round_participants')")) {
          return { rows: [{ present: true }], rowCount: 1 };
        }
        if (sql.includes("column_name = 'operation_id'")) {
          return { rows: [{ present: true }], rowCount: 1 };
        }
        if (sql.startsWith("SELECT * FROM rooms WHERE id = $1 FOR UPDATE")) {
          return {
            rows: [
              {
                id: roomId,
                code: "ABC234",
                status: "LOBBY",
                host_participant_id: hostId,
                participant_count: 2,
                current_round_id: null,
                matched_movie_id: null,
                state_version: 1,
                inactivity_ttl_seconds: 3600,
                last_activity_at: nowIso,
                expires_at: expiresIso,
                created_at: nowIso,
                updated_at: nowIso,
                deck_filter: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.startsWith("SELECT * FROM room_participants WHERE room_id = $1")) {
          return {
            rows: [
              {
                room_id: roomId,
                participant_id: hostId,
                display_name: "Host",
                role: "HOST",
                is_connected: true,
                joined_at: nowIso,
                last_seen_at: nowIso,
              },
              {
                room_id: roomId,
                participant_id: guestId,
                display_name: "Guest",
                role: "GUEST",
                is_connected: true,
                joined_at: nowIso,
                last_seen_at: nowIso,
              },
            ],
            rowCount: 2,
          };
        }
        if (sql.startsWith("SELECT COALESCE(MAX(round_number), 0)")) {
          return { rows: [{ next_round: 1 }], rowCount: 1 };
        }
        if (sql.startsWith("INSERT INTO rounds ")) {
          insertedRoundId = String(params[0]);
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith("INSERT INTO round_participants ")) {
          // 6 params per participant
          for (let i = 0; i < params.length; i += 6) {
            insertedFrozen.push({
              room_id: params[i],
              round_id: params[i + 1],
              participant_id: params[i + 2],
              frozen_role: params[i + 3],
              joined_at: params[i + 4],
              frozen_at: params[i + 5],
            });
          }
          return { rows: [], rowCount: insertedFrozen.length };
        }
        if (sql.startsWith("INSERT INTO candidates ")) {
          // 10 params per candidate
          for (let i = 0; i < params.length; i += 10) {
            insertedCandidates.push({
              id: params[i],
              round_id: params[i + 1],
              room_id: params[i + 2],
              movie_id: params[i + 3],
              position: params[i + 4],
              title: params[i + 5],
              poster_path: params[i + 6],
              overview: params[i + 7],
              release_date: params[i + 8],
              vote_average: params[i + 9],
            });
          }
          return { rows: [], rowCount: insertedCandidates.length };
        }
        if (sql.startsWith("INSERT INTO room_events ") || sql.startsWith("UPDATE ")) {
          return { rows: [], rowCount: 1 };
        }
        if (sql === "SELECT * FROM rooms WHERE id = $1;") {
          return {
            rows: [
              {
                id: roomId,
                code: "ABC234",
                status: "ACTIVE",
                host_participant_id: hostId,
                participant_count: 2,
                current_round_id: insertedRoundId,
                matched_movie_id: null,
                state_version: 3,
                inactivity_ttl_seconds: 3600,
                last_activity_at: nowIso,
                expires_at: expiresIso,
                created_at: nowIso,
                updated_at: nowIso,
                deck_filter: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql === "SELECT * FROM rounds WHERE id = $1;") {
          return {
            rows: [
              {
                id: insertedRoundId,
                room_id: roomId,
                round_number: 1,
                status: "ACTIVE",
                started_at: nowIso,
                completed_at: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.startsWith("SELECT * FROM round_participants WHERE room_id = $1")) {
          return { rows: insertedFrozen, rowCount: insertedFrozen.length };
        }
        if (sql.startsWith("SELECT * FROM candidates WHERE room_id = $1")) {
          return { rows: insertedCandidates, rowCount: insertedCandidates.length };
        }
        throw new Error(`Unexpected SQL in test fake: ${sql}`);
      },
    };

    const repo = new PostgresRoomRepository(fakeClient as unknown as Client, {
      enforceMigrationAuthority: true,
      clock: { now: () => new Date(nowIso) },
    });

    const result = await repo.startLobbyRound(roomId, hostId, {
      candidates: makeCandidates(20),
    });

    expect(result.room.status).toBe("ACTIVE");
    expect(result.candidates).toHaveLength(20);
    expect(result.frozenParticipants).toHaveLength(2);

    const candidateInserts = recorded.filter((q) => q.text.includes("INSERT INTO candidates"));
    const rpInserts = recorded.filter((q) => q.text.includes("INSERT INTO round_participants"));
    const eventInserts = recorded.filter((q) => q.text.includes("INSERT INTO room_events"));

    // Previously: 20 candidate inserts + 2 round_participants inserts + 2 room_events inserts = 24 queries.
    // Batched: 1 + 1 + 1 = 3 queries (saves 21 round-trips per round start).
    expect(candidateInserts).toHaveLength(1);
    expect(candidateInserts[0].params).toHaveLength(200);
    expect(rpInserts).toHaveLength(1);
    expect(rpInserts[0].params).toHaveLength(12);
    expect(eventInserts).toHaveLength(1);
    expect(eventInserts[0].text).toContain("ROSTER_FROZEN");
    expect(eventInserts[0].text).toContain("ROUND_STARTED");
    expect(recorded.length).toBeLessThanOrEqual(20);
  });

  it("memoizes positive authority schema checks and avoids duplicate candidate/vote SELECTs on recordVote", async () => {
    const nowIso = "2026-12-05T03:05:00.000Z";
    const expiresIso = "2026-12-05T04:05:00.000Z";
    const roomId = "room-vote-1";
    const roundId = "round-vote-1";
    const candId = "cand-0";
    const hostId = "p-host";
    const guestId = "p-guest";
    let roomVersion = 3;
    let roomStatus: "ACTIVE" | "MATCHED" = "ACTIVE";
    let matchedMovieId: number | null = null;
    const storedVotes: Array<Record<string, unknown>> = [];
    const recorded: RecordedQuery[] = [];

    const fakeClient = {
      async query(text: string, params: unknown[] = []) {
        recorded.push({ text, params });
        const sql = text.replace(/\s+/g, " ").trim();

        if (
          sql === "BEGIN;" ||
          sql === "COMMIT;" ||
          sql === "ROLLBACK;" ||
          sql.startsWith("SAVEPOINT ") ||
          sql.startsWith("RELEASE SAVEPOINT ") ||
          sql.startsWith("ROLLBACK TO SAVEPOINT ")
        ) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("to_regclass('round_participants')")) {
          return { rows: [{ present: true }], rowCount: 1 };
        }
        if (sql.includes("column_name = 'operation_id'")) {
          return { rows: [{ present: true }], rowCount: 1 };
        }
        if (sql.startsWith("SELECT * FROM rooms WHERE id = $1 FOR UPDATE")) {
          return {
            rows: [
              {
                id: roomId,
                code: "VOTE99",
                status: roomStatus,
                host_participant_id: hostId,
                participant_count: 2,
                current_round_id: roundId,
                matched_movie_id: matchedMovieId,
                state_version: roomVersion,
                inactivity_ttl_seconds: 3600,
                last_activity_at: nowIso,
                expires_at: expiresIso,
                created_at: nowIso,
                updated_at: nowIso,
                deck_filter: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.startsWith("SELECT * FROM room_participants WHERE room_id = $1 AND participant_id = $2")) {
          const pid = String(params[1]);
          return {
            rows: [
              {
                room_id: roomId,
                participant_id: pid,
                display_name: pid === hostId ? "Host" : "Guest",
                role: pid === hostId ? "HOST" : "GUEST",
                is_connected: true,
                joined_at: nowIso,
                last_seen_at: nowIso,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.startsWith("SELECT * FROM candidates WHERE id = $1 AND round_id = $2 AND room_id = $3")) {
          return {
            rows: [
              {
                id: candId,
                round_id: roundId,
                room_id: roomId,
                movie_id: 550,
                position: 0,
                title: "Fight Club",
                poster_path: "/fc.jpg",
                overview: "Overview",
                release_date: "1999-10-15",
                vote_average: 8.4,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.startsWith("SELECT participant_id FROM round_participants")) {
          return {
            rows: [{ participant_id: hostId }, { participant_id: guestId }],
            rowCount: 2,
          };
        }
        if (sql.startsWith("SELECT * FROM votes WHERE round_id = $1 AND participant_id = $2 AND operation_id = $3")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith("SELECT * FROM votes WHERE round_id = $1 AND participant_id = $2 AND (candidate_id = $3 OR movie_id = $4)")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith("SELECT * FROM candidates WHERE room_id = $1 AND round_id = $2 ORDER BY position ASC")) {
          return {
            rows: [
              {
                id: candId,
                round_id: roundId,
                room_id: roomId,
                movie_id: 550,
                position: 0,
                title: "Fight Club",
                poster_path: "/fc.jpg",
                overview: "Overview",
                release_date: "1999-10-15",
                vote_average: 8.4,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.startsWith("SELECT * FROM votes WHERE room_id = $1 AND round_id = $2 ORDER BY created_at ASC")) {
          return { rows: [...storedVotes], rowCount: storedVotes.length };
        }
        if (sql.startsWith("INSERT INTO votes ")) {
          const row = {
            id: params[0],
            room_id: params[1],
            round_id: params[2],
            participant_id: params[3],
            candidate_id: params[4],
            movie_id: params[5],
            vote: params[6],
            operation_id: params[7],
            created_at: params[8],
          };
          storedVotes.push(row);
          return { rows: [row], rowCount: 1 };
        }
        if (sql.startsWith("UPDATE room_participants SET last_seen_at")) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith("UPDATE rooms SET status = 'MATCHED'")) {
          roomStatus = "MATCHED";
          matchedMovieId = Number(params[0]);
          roomVersion = Number(params[1]);
          return {
            rows: [
              {
                id: roomId,
                code: "VOTE99",
                status: roomStatus,
                host_participant_id: hostId,
                participant_count: 2,
                current_round_id: roundId,
                matched_movie_id: matchedMovieId,
                state_version: roomVersion,
                inactivity_ttl_seconds: 3600,
                last_activity_at: nowIso,
                expires_at: expiresIso,
                created_at: nowIso,
                updated_at: nowIso,
                deck_filter: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.startsWith("UPDATE rooms SET state_version = $1")) {
          roomVersion = Number(params[0]);
          return {
            rows: [
              {
                id: roomId,
                code: "VOTE99",
                status: roomStatus,
                host_participant_id: hostId,
                participant_count: 2,
                current_round_id: roundId,
                matched_movie_id: matchedMovieId,
                state_version: roomVersion,
                inactivity_ttl_seconds: 3600,
                last_activity_at: nowIso,
                expires_at: expiresIso,
                created_at: nowIso,
                updated_at: nowIso,
                deck_filter: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.startsWith("UPDATE rounds SET status = 'COMPLETED'") || sql.startsWith("INSERT INTO room_events ")) {
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL in vote fake: ${sql}`);
      },
    };

    const repo = new PostgresRoomRepository(fakeClient as unknown as Client, {
      enforceMigrationAuthority: true,
      clock: { now: () => new Date(nowIso) },
    });

    // First vote (HOST LIKE -> stays ACTIVE)
    const v1 = await repo.recordVote(roomId, roundId, hostId, candId, 550, "LIKE", {
      operationId: "op-1",
    });
    expect(v1.room.status).toBe("ACTIVE");
    const firstVoteQueries = [...recorded];
    recorded.length = 0;

    // Second vote (GUEST LIKE -> unanimous MATCHED)
    const v2 = await repo.recordVote(roomId, roundId, guestId, candId, 550, "LIKE", {
      operationId: "op-2",
    });
    expect(v2.room.status).toBe("MATCHED");
    expect(v2.isMatched).toBe(true);
    expect(v2.room.matched_movie_id).toBe(550);

    // Schema catalog probes run ONCE on first vote and ZERO times on second vote
    expect(firstVoteQueries.filter((q) => q.text.includes("to_regclass('round_participants')"))).toHaveLength(1);
    expect(recorded.filter((q) => q.text.includes("to_regclass('round_participants')"))).toHaveLength(0);
    expect(recorded.filter((q) => q.text.includes("column_name = 'operation_id'"))).toHaveLength(0);

    // Only ONE candidate list SELECT and ONE vote list SELECT per vote (not duplicated post-insert)
    expect(
      recorded.filter((q) => q.text.includes("SELECT * FROM candidates WHERE room_id = $1 AND round_id = $2"))
    ).toHaveLength(1);
    expect(
      recorded.filter((q) => q.text.includes("SELECT * FROM votes WHERE room_id = $1 AND round_id = $2 ORDER BY"))
    ).toHaveLength(1);
  });
});
