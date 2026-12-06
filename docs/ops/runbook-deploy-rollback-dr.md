# CineMatch deployment, migration, rollback and disaster-recovery runbook (CINE-028)

Companion documents: [production env matrix](production-env-matrix.md) · [alerts](alerts.md) ·
[ADR-003](../adr/ADR-003-realtime-and-persistence-architecture.md) ·
[hosted staging qualification](../cine026-hosted-qualification.md).

**Owner gates (never automated by this runbook or by any agent):** production promotion, DNS,
secret creation/rotation, migrations or down-migrations on any hosted Supabase project, hosted
staging workflow dispatch, data deletion outside the sweep. Each step marked **[OWNER]** needs an
explicit owner go-ahead for that environment and that SHA.

## 1. Topology

| Component | Runs on | State | Notes |
| --- | --- | --- | --- |
| Next.js app (stable Next 16.x, Node 24.x) | Vercel serverless, N instances | stateless | All room authority goes through PostgreSQL row locks; instances share nothing in memory. Guest cookies are HMAC capabilities verified with the shared `CINEMATCH_CAPABILITY_SECRET`. |
| PostgreSQL (Supabase) | Supabase project, session pooler 5432 | authoritative | Migrations `001`–`006`. |
| Supabase Realtime | Supabase project | none (hints only) | Private broadcast `room:<id>` carrying `{roomId, version}` only; RLS on `realtime.messages` (migration 005). |
| Outbox worker `npm run realtime:worker` | one always-on supervised process **outside Vercel** (VM/container with restart policy) | none | Polls `room_events` and publishes pending hints in version order. Vercel functions cannot host it (no long-lived processes). At least one worker per environment; more than one is safe (per-room advisory lock). |
| Lifecycle sweep `npm run rooms:sweep` | scheduler on the worker host (`--loop-ms 300000`) or cron every 5–15 min | none | Expires TTL-lapsed rooms, purges `EXPIRED` rooms whose `expires_at` passed. |

Clients that lose the Realtime channel fall back to snapshot reads and `/api/rooms/[roomId]/events`
replay, so correctness never depends on Realtime delivery (rehearsed, §6).

## 2. Release procedure

1. PR CI green on the exact head SHA: lint, typecheck, unit, integration, local Supabase Realtime
   qualification, build + bundle secret scan, E2E (`.github/workflows/ci.yml`).
2. Stage A rehearsal on the same SHA (no secrets, disposable DB):
   `npm run test:cine028:migrations` and `npm run build && npm run test:cine028:rehearsal`.
3. Vercel **Preview** builds automatically for the PR. Previews are `noindex` + `Disallow: /` and
   carry no production/staging credentials (env matrix §Vercel scoping). Smoke: discovery pages
   render and show the TMDB credits block.
4. **[OWNER]** Apply pending migrations to **staging** (§3), then dispatch the hosted staging
   smoke for the merged SHA (§9). The CINE-026 hosted qualification
   (`docs/cine026-hosted-qualification.md`) is pinned to its own reviewed candidate.
5. Owner reviews and merges. **[OWNER]** Apply pending migrations to **production** first if the
   release needs them (expand-only changes, §3.4), then promote the build on Vercel.
6. Post-deploy (15 min): alerts A1, A2, A7 quiet; `robots.txt` on the production domain shows
   `Allow: /`, `Disallow: /api/`, `Host: <NEXT_PUBLIC_SITE_URL>`; page `<link rel="canonical">`
   uses the production origin; TMDB credits visible.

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

Apply on hosted Supabase through the Supabase CLI / dashboard migration tooling so each file gets a
row in `supabase_migrations.schema_migrations`. **[OWNER]** for every hosted project.

### 3.2 Verify history and schema (read-only)

```sql
SELECT version, name FROM supabase_migrations.schema_migrations ORDER BY version;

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

## 4. Realtime provider and background processes

1. **[OWNER]** Supabase Realtime: private channels only (`private_only = true` on the tenant,
   project setting "Allow public access" off). Migration 005 policies must be present (§3.2).
2. App instances: `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `SUPABASE_JWT_SECRET`,
   `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` (Production only).
3. Worker host: Node 24, `npm ci --omit=dev` from the same SHA as the deployed app, env
   `DATABASE_URL` (or `SUPABASE_PG_*`), `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, optional
   `CINEMATCH_OUTBOX_POLL_MS`. Command `npm run realtime:worker` under a supervisor with automatic
   restart. Healthy = `Realtime outbox worker ready (autonomous polling).` and alert A7 quiet. The
   worker refuses to start without PostgreSQL or with missing outbox columns.
4. Sweep: `npm run rooms:sweep -- --loop-ms 300000` on the same host (or cron
   `*/10 * * * * npm run rooms:sweep`). Read-only preview: `npm run rooms:sweep -- --dry-run`.
   Logs counts only. `--retention-seconds N` keeps `EXPIRED` rows N seconds longer for incident
   review (max 30 days); default 0 matches `DEFAULT_EXPIRED_ROOM_RETENTION_SECONDS`.
5. Worker/sweep deploys follow app deploys (same SHA). Rolling back the app rolls them back too.

Known limitation: the sweep and `findActiveRooms()` scan all non-expired rooms each run. That is
fine at MVP scale; add a bounded batch before large-scale load. Separately, the Realtime cold-path
first-broadcast latency after tenant idle is tracked in issue #81 (not qualified here).

## 5. Rollback

### 5.1 Application (first response, minutes)

1. **[OWNER]** Vercel → Deployments → previous Production deployment → *Promote / Instant
   Rollback*. No rebuild, no DNS change.
2. Redeploy the worker/sweep host to the same previous SHA.
3. Verify: alerts A1/A2 recover; one room create/join/vote smoke; `robots.txt` and canonical as in
   §2 step 6.

Schema stays as is: migrations are expand-only for app rollbacks inside the 001–006 range, so an
older build keeps working against a newer schema unless its release notes say otherwise.

### 5.2 Database (rare, owner decision, data-destructive)

Prefer a **forward fix** migration. Down migrations destroy data (table in §3.4). If a down
migration is approved **[OWNER]**:

1. Roll the app back first (§5.1) to a build older than the migration being reversed.
2. Stop the worker and sweep.
3. Take a fresh backup (Supabase dashboard backup / PITR mark if the plan provides it).
4. Apply the down files newest first, one transaction each, removing the history row each time.
5. Run §3.2; restart worker and sweep; smoke test.

The whole 006_down → 001_down → 001 → 006 cycle was rehearsed on a disposable database with a live
row present: no CineMatch object survived the rollback, and the re-applied schema dump had the
same SHA-256 as the first apply (`reapplyIdenticalSchema: true`).

## 6. Disaster recovery

| Scenario | Detection | Recovery | Rehearsed |
| --- | --- | --- | --- |
| Realtime provider outage | A7, A8 | Nothing to replay by hand. Mutations keep committing; clients use snapshot + replay; the worker drains pending hints in version order once the provider returns. | **Yes**, local stub provider stopped mid-session (`providerOutage`) |
| Worker crash | A11, A7 | Supervisor restart; idempotent per-room advisory lock, no duplicate side effects (clients ignore stale/duplicate versions). | Worker restart covered by CINE-018/026 local qualification; outage drain here |
| App instance loss / multi-instance | A1 | Stateless; any instance serves any guest (shared DB + shared capability secret). | **Yes**, two `next start` instances, 2–5 players (`twoInstance`) |
| Bad deploy | A1/A2 after deploy | §5.1 | Procedure documented; Vercel promotion is **NOT RUN** (owner gate) |
| Bad migration | A6/A11, schema check | forward fix, else §5.2 | **Yes** on disposable DB (`migration-rehearsal.json`) |
| Database loss / corruption | Supabase status, A5 | **[OWNER]** Restore from Supabase backup/PITR into the same project or a new one, update `DATABASE_URL`/pooler secrets, run §3.2, redeploy. Rooms are short-lived (24 h TTL); guests rejoin with new rooms if data is lost. | Restore from a hosted backup is **NOT RUN** (needs owner and plan confirmation of backup/PITR availability) |
| Capability secret compromise | owner | **[OWNER]** rotate `CINEMATCH_CAPABILITY_SECRET` on every instance at once and redeploy; all guest sessions end. | NOT RUN |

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
