# CineMatch operational monitors and actionable alerts (CINE-028)

Every alert below names its **signal source**, an exact **query or log filter**, a **threshold**, a
**severity**, and the **first three actions**. All sources are non-PII by construction: the
`[CINEMATCH_ROOM_OBS]` record (CINE-027, `src/lib/server/observability/roomMetrics.ts`) carries
`op`, `status`, `outcome`, `ms`, in-flight counters and an 8-hex per-process salted room token
`r`, and never a room ID, room code, display name, cookie, token or IP. The runtime rehearsal
(`docs/artifacts/cine-028/runtime-rehearsal.json`, section `observability`) parses every emitted
record and asserts zero room IDs, codes, display names or capability secret in the logs.

Thresholds are initial values sized for the MVP (2–5 guests per room, CINE-027 budget:
state-event p95 ≤ 2000 ms). They are proposals for the owner to confirm; changing them does not
change product behaviour.

## Where the signals come from

| Source | How to read it |
| --- | --- |
| App logs (Vercel → Project → Logs, or a log drain) | Filter on the bracketed tag, e.g. `[CINEMATCH_ROOM_OBS]`. Each OBS line is `[CINEMATCH_ROOM_OBS] {json}`. |
| Worker logs (process supervisor of `npm run realtime:worker`) | `Realtime outbox worker ready`, `Realtime worker sweep failed`, `[CINEMATCH_REALTIME_*]`. |
| Sweep logs (scheduler of `npm run rooms:sweep`) | `[CINEMATCH_ROOM_SWEEP] sweep {json}` / `sweep_failed` / `failed`. |
| Database (read-only SQL, Supabase SQL editor or a read-only role) | Outbox queries below. Never run writes from a monitor. |

### Outbox health queries (read-only)

```sql
-- Q1 backlog and age
SELECT count(*) FILTER (WHERE NOT dispatched AND NOT poison)                         AS pending,
       count(*) FILTER (WHERE poison)                                                AS poison,
       coalesce(extract(epoch FROM now() - min(created_at)
         FILTER (WHERE NOT dispatched AND NOT poison))::int, 0)                     AS oldest_pending_s,
       coalesce(max(retry_count) FILTER (WHERE NOT dispatched AND NOT poison), 0)    AS max_retry
FROM public.room_events;

-- Q2 rooms waiting on the provider (count only, no identifiers needed for paging)
SELECT count(DISTINCT room_id) FROM public.room_events WHERE NOT dispatched AND NOT poison;

-- Q3 lifecycle backlog (what the sweep should have handled)
SELECT count(*) FILTER (WHERE status <> 'EXPIRED' AND expires_at <= now()
         AND last_activity_at + make_interval(secs => inactivity_ttl_seconds) <= now()) AS expirable,
       count(*) FILTER (WHERE status = 'EXPIRED' AND expires_at <= now())               AS purgeable
FROM public.rooms;
```

## Alerts

| ID | Signal | Threshold | Severity | First actions |
| --- | --- | --- | --- | --- |
| A1 Room API 5xx rate | OBS lines with `outcome` in `server_error`,`exception` ÷ all OBS lines | > 2 % over 5 min with ≥ 50 requests, **or** ≥ 5 in 5 min for `op` ∈ `create`,`join`,`start`,`vote` | P1 | 1) Look for `[CINEMATCH_DB_CAPACITY]` / `[CINEMATCH_DB_CONNECTION_ERROR]` in the same window (A4/A5). 2) Check the last deploy; if the spike started with it, follow runbook §5.1 (instant app rollback). 3) Check Supabase status/project health. |
| A2 Vote / start latency | OBS `ms` p95 for `op` ∈ `vote`,`start` | p95 > 2000 ms over 10 min (CINE-027 state-event budget) | P2 | 1) Compare `inFlight`/`peakInFlight`; rising in-flight = pool saturation (A4). 2) Check DB CPU/locks in Supabase. 3) Check `opPeakInFlight` for a single hot room. |
| A3 Join/create client-error burst | OBS `status` 429 for `create`/`join` | ≥ 20 in 5 min | P3 | Expected abuse control (CINE-021 limits are unchanged). Confirm it is one source; no action unless legitimate users report it. Do not raise limits from an alert. |
| A4 DB capacity | Log `[CINEMATCH_DB_CAPACITY]` | ≥ 3 in 5 min | P1 | 1) Session-pooler connections vs pool size (`CINEMATCH_PG_POOL_MAX`, default 2 per instance on the session pooler). 2) Count of live instances × pool max must stay below the pooler limit. 3) Scale pooler or lower per-instance max; never switch to the transaction pooler (6543). |
| A5 DB connectivity | Log `[CINEMATCH_DB_CONNECTION_ERROR]` (fields `component`, `phase`, `code` only) | ≥ 5 in 5 min | P1 | 1) Supabase project paused/maintenance? 2) Credential rotated without redeploy? 3) TLS/CA errors after a config change → revert config. |
| A6 Rate-limit store unavailable | Log `[CINEMATCH_RATE_LIMIT_UNAVAILABLE]` | any | P1 | Migration 006 missing or `cinematch_private` privileges broken. Verify migration history (runbook §3.2) before anything else. Requests fail closed meanwhile. |
| A7 Outbox backlog age | Q1 `oldest_pending_s` | > 60 s for 5 min | P1 | 1) Is the worker running (`Realtime outbox worker ready` since last restart, no crash loop)? 2) Look for A8/A9 tags. 3) Clients degrade to snapshot + `/events` replay, so state stays correct; restore the worker first, then the provider. |
| A8 Provider unavailable | Log `[CINEMATCH_REALTIME_UNAVAILABLE]` (worker or app) | any, sustained > 2 min | P2 | 1) Supabase Realtime status. 2) Outbox keeps hints pending without poisoning (rehearsed: `providerOutage` in the runtime artifact). 3) No manual replay needed: the worker drains in version order after recovery. |
| A9 Provider authorization | Log `[CINEMATCH_REALTIME_AUTH]` | any | P1 | Publisher key or project URL wrong/rotated. Fix `SUPABASE_SECRET_KEY`/`SUPABASE_URL` on app + worker; hints retry with the 60–900 s authorization backoff. |
| A10 Poisoned hints | Q1 `poison` | > 0 (any increase) | P2 | `[CINEMATCH_REALTIME_REJECTED]`: provider rejected the same hint 3×. Room state is still correct (replay); inspect payload size/limits. Do not delete rows from a monitor. |
| A11 Worker down | No `Realtime outbox worker ready` after a restart, or supervisor reports exit ≠ 0, or `Realtime worker startup failed` | any | P1 | Startup logs give only `name`, SQLSTATE and missing column. Missing column = migration not applied → runbook §3. |
| A12 Sweep not running | No `[CINEMATCH_ROOM_SWEEP] sweep` line in 2 × schedule interval, or Q3 `expirable` > 0 for > 1 h | as stated | P3 | Restart the scheduler; run `npm run rooms:sweep -- --dry-run` then `npm run rooms:sweep`. Rooms past TTL are already unusable for play; this is retention hygiene. |
| A13 Sweep failure | `[CINEMATCH_ROOM_SWEEP] sweep_failed` or `failed` | 3 consecutive | P2 | Label is `Name[:SQLSTATE]` only. Transactions roll back, so retry is safe. |
| A14 Fast-path misconfiguration | App log `Room notification dispatch failed; retry remains pending.` with `{"category":"other"}` on most mutations | > 50 % of mutations for 10 min | P3 | App instances are missing `SUPABASE_URL`/`SUPABASE_SECRET_KEY`; the worker still delivers, but with worker-poll latency. Seen deliberately in the rehearsal topology. |

## Health indicators (dashboard tiles)

1. OBS request rate by `op`, 5xx rate (A1), p95 `ms` for `vote`/`start` (A2).
2. Outbox `pending`, `oldest_pending_s`, `poison` (Q1) every minute.
3. Worker liveness (last `ready` + absence of crash loop) and last successful sweep time.
4. Supabase project status (DB, pooler, Realtime).

## What alerts never do

- No automatic production deploy, rollback, DNS change, migration or data deletion.
- No room ID, code, display name, cookie, JWT or IP in alert payloads. Use the 8-hex `r` token to
  correlate lines of one room within one process only.
