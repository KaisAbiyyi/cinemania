# CineMatch deployment, migration, rollback and disaster-recovery runbook (CINE-028 / GH-120)

Companion documents: [production env matrix](production-env-matrix.md) · [alerts](alerts.md) ·
[ADR-003](../adr/ADR-003-realtime-and-persistence-architecture.md).

**Owner gates (never automated by this runbook or by any agent):** production promotion, DNS,
secret creation/rotation, migrations or down-migrations on any hosted Neon PostgreSQL branch/database,
data deletion outside the sweep. Each step marked **[OWNER]** needs an explicit owner go-ahead for
that environment and that SHA.

## 1. Topology (Vercel + Neon PostgreSQL + HTTP Adaptive Polling)

| Component | Runs on | State | Notes |
| --- | --- | --- | --- |
| Next.js app (stable Next 16.x, Node 24.x) | Vercel serverless, N instances | stateless | All room authority goes through PostgreSQL row locks; instances share nothing in memory. Guest cookies are HMAC capabilities verified with the shared `CINEMATCH_CAPABILITY_SECRET`. |
| PostgreSQL (Neon) | Neon project, pooled connection string (`DATABASE_URL` with `sslmode=require`) | authoritative | Canonical migrations `001`–`006` applied via `npm run db:migrate -- --confirm-host=<host>` (tracked in `public.schema_migrations`). Standard system CA TLS (`rejectUnauthorized: true`). |
| Client sync (HTTP Adaptive Polling) | Browser (`src/lib/realtime/roomRealtime.ts`, `RoomLobby.tsx`) | monotonic `stateVersion` gate | Polls `GET /api/rooms/[roomId]` every **2000 ms** while visible and **8000 ms** while hidden, wakes immediately on `visibilitychange`/focus/online and after local mutations (`pollNow()`), and terminates cleanly on HTTP `401`/`403`/`404`/`410`. Zero external WebSocket broker or outbox worker VM required. |
| Lifecycle sweep `npm run rooms:sweep` | Scheduled job / cron every 5–15 min (optional) | none | Expires TTL-lapsed rooms, purges `EXPIRED` rooms whose `expires_at` passed. |

Because synchronization uses direct authoritative HTTP polling against `GET /api/rooms/[roomId]`
reconciled by `roomReconciler.ts`, production requires **zero Supabase projects** and **zero
separate VM/container processes** for `realtime:worker`. `POST /api/rooms/[roomId]/realtime-token`
returns `410 Gone` (`REALTIME_TRANSPORT_DEPRECATED`) without requiring `SUPABASE_JWT_SECRET`.

## 2. Release procedure

1. PR CI green on the exact head SHA: lint, typecheck, unit, integration, build + bundle secret
   scan, CINE-028 ops rehearsal (including fresh Neon migration runner verification), and E2E
   (`.github/workflows/ci.yml`, zero Docker Supabase dependency).
2. Local / Stage A rehearsal on the same SHA (no secrets, disposable DB):
   `npm run test:cine028:migrations`, `node scripts/db/verify-neon-migrate.cjs`, and
   `npm run build && npm run test:cine028:rehearsal`.
3. Vercel **Preview** builds automatically for the PR. Previews are `noindex` + `Disallow: /` and
   carry no production credentials (env matrix §Vercel scoping). Smoke: discovery pages render and
   show the TMDB credits block.
4. Independent reviewer verifies exact HEAD SHA and merges (or owner merges).
5. **[OWNER]** Apply pending migrations to **Neon Production** first if the release needs them
   (expand-only changes, §3.4) using `npm run db:migrate -- --dry-run` followed by
   `npm run db:migrate -- --confirm-host=<neon-host>`, then promote the build on Vercel.
6. Post-deploy (15 min): alerts A1, A2 quiet; `robots.txt` on the production domain shows
   `Allow: /`, `Disallow: /api/`, `Host: <NEXT_PUBLIC_SITE_URL>`; page `<link rel="canonical">`
   uses the production origin; TMDB credits visible; two-browser room create/join/start/vote
   converges via HTTP polling.

## 3. Database migrations

### 3.1 Order

Forward, each file in its **own** transaction, recorded in the migration history:

```
001_create_room_schema.sql
002_guest_capability_sessions.sql
003_round_roster_freeze.sql
004_vote_operation_idempotency.sql
005_realtime_authorization.sql
006_cinematch_security_hardening.sql
```

Backward (only after the application has been rolled back to a build that does not need the
schema, see §5.2), each in its own transaction, history row removed:

```
006_down_cinematch_security_hardening.sql
005_down_realtime_authorization.sql
004_down_vote_operation_idempotency.sql
003_down_round_roster_freeze.sql
002_down_guest_capability_sessions.sql
001_down_room_schema.sql
```

Migrations are **not** individually re-runnable (plain `CREATE TABLE`/`CREATE SCHEMA`). Replaying
an applied file fails and its transaction rolls back without changing the schema (rehearsed:
`replayWithoutLedgerFailsClosed`). Always check history first (§3.2) and apply only missing
versions. Do not paste SQL into the editor twice.

Apply on **Neon PostgreSQL** using the idempotent migration runner (`scripts/db/migrate-neon.cjs`).
The runner refuses to write unless `--confirm-host=<host>` matches `DATABASE_URL`, automatically
creates minimal compatibility roles/schemas (`anon`, `authenticated`, `service_role`, `auth`,
`realtime`) safe for Neon's non-superuser `neondb_owner`, applies each pending migration in its own
transaction, and records SHA-256 checksums in `public.schema_migrations`. **[OWNER]** for every
hosted database.

```sh
# Read-only inspection:
DATABASE_URL="postgresql://neondb_owner:<password>@<ep-host>.aws.neon.tech/neondb?sslmode=require" \
  npm run db:migrate -- --dry-run

# Confirmed idempotent apply:
DATABASE_URL="postgresql://neondb_owner:<password>@<ep-host>.aws.neon.tech/neondb?sslmode=require" \
  npm run db:migrate -- --confirm-host=<ep-host>.aws.neon.tech
```

### 3.2 Verify history and schema (read-only)

```sql
SELECT version, name, applied_at FROM public.schema_migrations ORDER BY version;

SELECT n.nspname, c.relname, c.relrowsecurity
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND (
  (n.nspname = 'public' AND c.relname IN ('rooms','room_participants','rounds','candidates','votes',
    'room_events','guest_capability_sessions','round_participants'))
  OR (n.nspname = 'cinematch_private' AND c.relname = 'room_request_limits'))
ORDER BY 1, 2;                                   -- expect 9 rows, relrowsecurity = true

SELECT policyname FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'messages'
ORDER BY 1;  -- cinematch_room_insert_fence, cinematch_room_select_allow, cinematch_room_select_fence

SELECT column_name FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'room_events'
  AND column_name IN ('permanent_retry_count', 'retry_not_before');  -- 005 and 006 present
```

For a full catalog comparison against the canonical files use the existing read-only checker
`tests/hosted-supabase/schema-consistency.cjs` (CINE-026), which also prints the history.

### 3.3 RLS and role isolation (what the schema guarantees)

Rehearsed on a fresh database by `scripts/cine028/migration-rehearsal.cjs`
(`docs/artifacts/cine-028/migration-rehearsal.json`, sections `roleIsolation` and `behaviour`):

| Role | Application tables | `cinematch_private` | Behaviour verified |
| --- | --- | --- | --- |
| `anon` | no privilege at all | no `USAGE` | `SELECT` on `rooms` and on `room_request_limits` → permission denied |
| `authenticated` | `SELECT` only on `rooms`, `room_participants`, `rounds`, `candidates`, `round_participants`; no writes | no `USAGE` | with participant JWT claims reads exactly its own participant row; without claims reads nothing; `UPDATE rooms` → permission denied |
| `service_role` | full DML on all CineMatch tables | `USAGE` + DML on `room_request_limits` | server authority role |
| table owner (`postgres` on Supabase) | owner, not subject to RLS (no `FORCE ROW LEVEL SECURITY`) | owner | the application connects as this role through the session pooler |
| any **new** login role | no privilege | no `USAGE` | `SELECT rooms` → permission denied (`ungrantedRunnerRoleDenied`) |

If a dedicated app/runner role replaces `postgres`, grant it `service_role` membership (or the
equivalent explicit grants **including** `USAGE` on schema `cinematch_private` and `USAGE, SELECT`
on `room_events_id_seq`) and re-run §3.2 plus the rate-limit smoke (alert A6 fires if
`cinematch_private` access is missing). This is the documented cause of the historical
`postgres` vs `cinematch_runner` mismatch (CINE-014). **[OWNER]** role changes.

The retention trigger from migration 004 blocks `DELETE` of any room that is not `EXPIRED` with
`expires_at` in the past (rehearsed `retentionBlocksLiveDelete` / `retentionAllowsExpiredDelete`).
Manual deletes of live rooms therefore fail by design; use the sweep.

### 3.4 Compatibility rule

Releases must be **expand → deploy → contract**: a migration that adds schema ships before the
code that needs it; code that stops using schema ships before a migration that removes it. Every
current down migration removes schema the current code reads, so a down migration is only safe
after the application has been rolled back to a build that predates the matching up migration.

| Down migration | Effect on live data | Code that must be gone first |
| --- | --- | --- |
| `006_down` | drops `room_events.retry_not_before`, `cinematch_private.room_request_limits` (rate-limit buckets) | outbox backoff scan and Postgres rate limiting (CINE-021+) |
| `005_down` | drops Realtime RLS policies and `permanent_retry_count` (private channels stop authorizing) | private-channel realtime (CINE-018+) |
| `004_down` | drops vote `operation_id`, immutability and retention triggers | vote idempotency (CINE-017+) |
| `003_down` | drops frozen round rosters | round start/voting (CINE-015+) |
| `002_down` | drops guest capability sessions: **every guest session is invalidated** | guest identity (CINE-013+) |
| `001_down` | drops every CineMatch table: **all rooms are lost** | all CineMatch features |

## 4. Client synchronization and background processes

1. **Client sync (no external broker):** `CineMatchVotingClient.tsx` and `RoomLobby.tsx` poll
   `GET /api/rooms/[roomId]` every **2000 ms** while visible and **8000 ms** while hidden, waking
   immediately on `visibilitychange`/focus/online and right after local mutations (`join`, `start`,
   `vote`, `retry`, `filters`). Terminal responses (`401`/`403`/`404`/`410`) stop polling
   immediately and clear private room data.
2. **Production Vercel environment:** Configure only the 5 server secrets (`DATABASE_URL`,
   `CINEMATCH_CAPABILITY_SECRET`, `TMDB_API_RAT`, `YOUTUBE_API_KEY`, `IPINFO_TOKEN`) and public
   config (`NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_TMDB_POSTER_URL`, `NEXT_PUBLIC_IMAGE_BASE_URL`).
   No Supabase variables or `realtime:worker` host are required.
3. **Room lifecycle sweep (optional scheduled cleanup):** `npm run rooms:sweep` (or cron
   `*/10 * * * * npm run rooms:sweep`) with `DATABASE_URL` configured. Read-only preview:
   `npm run rooms:sweep -- --dry-run`. Logs counts only. `--retention-seconds N` keeps `EXPIRED`
   rows N seconds longer for incident review (max 30 days); default 0 matches
   `DEFAULT_EXPIRED_ROOM_RETENTION_SECONDS`.

Known limitation: the sweep and `findActiveRooms()` scan all non-expired rooms each run. That is
fine at MVP scale; add a bounded batch before large-scale load.

## 5. Rollback

### 5.1 Application (first response, minutes)

1. **[OWNER]** Vercel → Deployments → previous Production deployment → *Promote / Instant
   Rollback*. No rebuild, no DNS change.
2. Verify: alerts A1/A2 recover; one room create/join/vote smoke; `robots.txt` and canonical as in
   §2 step 6.

Schema stays as is: migrations are expand-only for app rollbacks inside the 001–006 range, so an
older build keeps working against a newer schema unless its release notes say otherwise.

### 5.2 Database (rare, owner decision, data-destructive)

Prefer a **forward fix** migration or a **Neon instant branch / PITR restore**. Down migrations
destroy data (table in §3.4). If a down migration is approved **[OWNER]**:

1. Roll the app back first (§5.1) to a build older than the migration being reversed.
2. Pause any scheduled `rooms:sweep` job.
3. Create a Neon backup branch (or record the PITR LSN/timestamp).
4. Apply the down files newest first, one transaction each, removing the corresponding row from
   `public.schema_migrations` each time.
5. Run §3.2; re-enable sweep; smoke test.

The whole 006_down → 001_down → 001 → 006 cycle was rehearsed on a disposable database with a live
row present: no CineMatch object survived the rollback, and the re-applied schema dump had the
same SHA-256 as the first apply (`reapplyIdenticalSchema: true`).

## 6. Disaster recovery

| Scenario | Detection | Recovery | Rehearsed |
| --- | --- | --- | --- |
| Transient network / Vercel timeout during poll | Client banner (`reconnecting` / `degraded`) | Polling loop backs off exponentially, honours `Retry-After`, and resumes live 2 s polling automatically once `GET /api/rooms/[roomId]` succeeds. | **Yes**, unit tests (`room-realtime-recovery.test.ts`) |
| App instance loss / multi-instance | A1 | Stateless; any Vercel instance serves any guest (shared Neon DB + shared capability secret). | **Yes**, two `next start` instances, 2–5 players (`twoInstance`) |
| Bad deploy | A1/A2 after deploy | §5.1 | Procedure documented; Vercel promotion is **NOT RUN** (owner gate) |
| Bad migration | A6/A11, schema check | forward fix or Neon branch restore, else §5.2 | **Yes** on disposable DB (`migration-rehearsal.json` + `verify-neon-migrate.cjs`) |
| Database loss / corruption | Neon status, A5 | **[OWNER]** Restore from Neon Point-in-Time Restore (PITR) into a new branch/endpoint, update `DATABASE_URL` in Vercel Production, run §3.2, redeploy. Rooms are short-lived (24 h TTL); guests rejoin with new rooms if data is lost. | Hosted Neon PITR restore is **NOT RUN** (owner gate) |
| Capability secret compromise | owner | **[OWNER]** rotate `CINEMATCH_CAPABILITY_SECRET` on Vercel Production and redeploy; all guest sessions end. | NOT RUN |

## 7. TMDB attribution and terms

The shared footer (`src/components/layout/Footer.tsx`, rendered by the root layout on every route)
shows the TMDB logo (`public/tmdb-attribution.svg`, linked to `https://www.themoviedb.org/`) and the
exact notice "This product uses the TMDB API but is not endorsed or certified by TMDB."
`tests/e2e/cine028-tmdb-attribution.spec.ts` checks it on discovery (`/`, `/movie`, `/tv`), search,
the CineMatch landing, create/join, a live room lobby and an unknown room, plus server-rendered
HTML for the detail route. The TMDB API token stays server-only (env matrix). The logo stays less
prominent than the Cinemania brand, which is required by the TMDB logo guidelines.

Known gap: under the offline TMDB mock, the movie detail page crashes on the client
(`DetailHeaderInfo` reads `releaseData.results` without a guard) and the root `global-error`
boundary, which has no footer, replaces the page. This is pre-existing and outside CINE-028's
scope; tracked as a follow-up.

## 8. Rehearsal commands (Stage A, zero secrets)

```sh
npm run test:cine028:migrations -- --out docs/artifacts/cine-028/migration-rehearsal.json
npm run build
npm run test:cine028:rehearsal -- --out docs/artifacts/cine-028/runtime-rehearsal.json
```

Both scripts create a brand-new PostgreSQL cluster with `initdb` in the OS temp directory, bound to
`127.0.0.1` with loopback-only trust, and delete it afterwards. They refuse to start when
`DATABASE_URL`, `SUPABASE_PG_*`, `SUPABASE_SECRET_KEY`, `SUPABASE_SERVICE_ROLE_KEY` or
`SUPABASE_JWT_SECRET` is set, so they cannot touch a hosted database. They need the PostgreSQL
server binaries (`initdb`, `pg_ctl`, `psql`, `pg_dump`); set `CINE028_PG_BIN` if they are not on
`PATH`.

## 9. Hosted staging smoke (Stage B, owner-gated)

`.github/workflows/cine028-hosted-smoke.yml` runs `scripts/cine028/hosted-smoke.cjs` against the
designated staging project (`dmrbticnsczhyaiftrar`) at the exact `main` SHA it is dispatched on.

**[OWNER]** Dispatch (only from `main`, after the change is merged):

```sh
gh workflow run cine028-hosted-smoke.yml --repo KaisAbiyyi/cinemania --ref main \
  -f project=dmrbticnsczhyaiftrar -f exclusive=true
```

then approve the `cine026-staging` environment deployment when GitHub asks.

What it does:
- two `next start` instances (`NODE_ENV=production`) share the staging database through the session
  pooler with strict TLS; the outbox worker delivers to the real Supabase Realtime;
- an anchor room plus rooms of 2, 3, 4 and 5 players. Every member subscribes to its private channel
  like the browser does and must receive the `{roomId, version}` hints, including the final MATCHED
  version. A capability for the anchor room, pointed at each room's topic, must receive nothing;
- the same cross-instance, rejoin, negative-control, idempotency, unanimity and no-vote-leak
  assertions as Stage A, then `rooms:sweep --dry-run` (read-only) and an OBS privacy scan;
- retention-compliant cleanup of exactly the rooms it created, then an empty-tenant readback.

What it refuses: a dispatch from any other ref or project, a missing exclusive-window confirmation,
`DATABASE_URL`/SQLite/loopback-realtime switches, a PG host or user that does not identify the
staging project, port 6543, `sslmode=disable`, a tenant that already holds rooms, a busy hosted lease
(shared with the CINE-026 harness), or missing migrations (it never applies any).

Known residue: rate-limit buckets in `cinematch_private.room_request_limits` keyed by the per-run
HMAC secret (no identifiers; unusable after the run).

The redacted report is uploaded as the `cine028-hosted-smoke-<run id>` artifact.
