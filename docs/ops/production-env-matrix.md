# CineMatch production environment matrix (CINE-028)

Source of truth for every environment variable the application, the realtime outbox worker and the
room lifecycle sweep read. `tests/unit/cine028-env-matrix.test.ts` parses the table below and fails
when code reads a variable that is not listed, when a `NEXT_PUBLIC_*` variable is not classed
`public`, when a server secret is referenced from a `"use client"` file, or when `.env.example`
carries a non-placeholder secret value. The production build is additionally gated by
`npm run test:bundle-secrets` (CI `build` job), which builds with synthetic sentinel secrets and
fails if any of them appears in `.next/static`.

Values are never written here, in issues, in PRs or in artifacts. Names only.

## Classes

| Class | Meaning | Where it may live |
| --- | --- | --- |
| `public` | Inlined into the browser bundle at build time (`NEXT_PUBLIC_*`). Must never be a secret. | Vercel Production + Preview, `.env.example` real defaults allowed |
| `server-secret` | Credential. Server runtime only; never `NEXT_PUBLIC_`, never in client files, never logged. | Vercel **Production** only (and the separate `cine026-staging` GitHub environment for hosted qualification). **Preview-forbidden.** |
| `server-config` | Non-secret server setting. | Any server environment |
| `platform` | Set by Node/Next/Vercel; do not set by hand. | n/a |
| `test-only` | Rehearsal/CI switches. Must be unset in Production. | CI, local, disposable rehearsal |

## Matrix

| Name | Class | Required in production | Read by | Notes |
| --- | --- | --- | --- | --- |
| `TMDB_API_RAT` | server-secret | yes | `src/services/tmdbApi.ts` | TMDB v4 read token. Missing → upstream 401 on discovery. |
| `YOUTUBE_API_KEY` | server-secret | yes (trailers) | `src/app/api/youtube/route.ts` | Missing → HTTP 500 on the trailer proxy only. |
| `IPINFO_TOKEN` | server-secret | yes (region) | `src/app/api/geolocation/route.ts` | Missing → fallback region for external IPs fails (500). |
| `CINEMATCH_CAPABILITY_SECRET` | server-secret | **yes, hard fail** | `src/lib/server/auth/guestCapability.ts` | HMAC key for guest capability cookies and rate-limit bucket keys. ≥16 bytes (use 32 random bytes). Production throws `CAPABILITY_SECRET_MISSING` without it. **Must be identical on every app instance of one environment** (cookies minted on instance A are verified on instance B: rehearsed by `scripts/cine028/runtime-rehearsal.cjs`). **Must differ between Production, staging and any preview.** Rotation invalidates every live guest session (all rooms lose access); rotate only in a maintenance window. |
| `DATABASE_URL` | server-secret | yes (or `SUPABASE_PG_*`) | `src/lib/server/room/roomStore.ts` | Shared PostgreSQL authority. Without it production fails closed (`DURABLE_STORE_UNCONFIGURED`). |
| `SUPABASE_PG_HOST` | server-config | alt. to `DATABASE_URL` | `roomStore.ts` | Session pooler host (port 5432). Never the transaction pooler (6543). |
| `SUPABASE_PG_PORT` | server-config | no (5432) | `roomStore.ts` | |
| `SUPABASE_PG_USER` | server-config | no (`postgres`) | `roomStore.ts` | Role must own or be granted the CineMatch tables (see runbook §3.3). |
| `SUPABASE_PG_PASSWORD` | server-secret | with `SUPABASE_PG_HOST` | `roomStore.ts` | Partial config fails closed. |
| `SUPABASE_PG_DATABASE` | server-config | no (`postgres`) | `roomStore.ts` | |
| `SUPABASE_PG_SSLMODE` | server-config | no | `roomStore.ts` | Strict TLS with the bundled Supabase root CA by default; `disable` is only honoured for loopback-style use. Never set `disable` in production. |
| `CINEMATCH_PG_POOL_MAX` | server-config | no | `roomStore.ts` | 1–10. Defaults to 2 on the Supabase session pooler, 10 otherwise. |
| `CINEMATCH_OUTBOX_SCHEMA` | server-config | no (`public`) | `scripts/realtime-worker.ts` only | Leave unset. The app's `getRoomAuthorityStore()` and `npm run rooms:sweep` (writes and `--dry-run`) do not read it and use the connection's `search_path`; setting it on the worker alone would point the worker at a different `room_events` table than the app writes. |
| `SUPABASE_URL` | server-config | yes (realtime) | `roomStore.ts` (fast path), `scripts/realtime-worker.ts` | Must be `https://<ref>.supabase.co`. Without it on app instances every mutation logs `Room notification dispatch failed` and only the worker delivers hints. |
| `SUPABASE_SECRET_KEY` | server-secret | yes (realtime) | `roomStore.ts`, `scripts/realtime-worker.ts` | Private broadcast credential. Elevated. |
| `SUPABASE_JWT_SECRET` | server-secret | yes (realtime) | `src/lib/server/auth/roomAuth.ts` | Signs the short-lived private-channel token returned by `/api/rooms/[roomId]/realtime-token`. |
| `NEXT_PUBLIC_SUPABASE_URL` | public | yes (realtime) | `src/components/cinematch/voting/CineMatchVotingClient.tsx` | Browser Realtime client. Same project as `SUPABASE_URL`. |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | public | yes (realtime) | `CineMatchVotingClient.tsx` | Publishable key only. Never the secret/service key. |
| `NEXT_PUBLIC_TMDB_POSTER_URL` | public | no (default) | images, `next.config.ts` | Default `https://image.tmdb.org/t/p`. |
| `NEXT_PUBLIC_IMAGE_BASE_URL` | public | no (default) | images, `next.config.ts` | Default `https://image.tmdb.org/t/p`. |
| `NEXT_PUBLIC_SITE_URL` | public | **yes for Production** | `src/lib/metadata.ts`, `src/app/robots.ts` | Canonical origin (`https://<production-domain>`). Drives `metadataBase`, canonical links and `robots.txt` `Host`. Placeholder hosts (`example.com`, `cinemania.com`, `yourdomain.com`) are rejected. **Do not set it on Preview**: previews stay `noindex` + `Disallow: /` from `VERCEL_ENV=preview` regardless. |
| `CINEMATCH_APP_ORIGIN` | server-config | self-hosted only | `src/lib/server/auth/requestOrigin.ts` | Exact public origin behind a TLS terminator. On Vercel leave unset (`VERCEL=1` derives `https://<host>`). |
| `CINEMATCH_ROOM_OBSERVABILITY` | server-config | no (on in production) | `src/lib/server/observability/roomMetrics.ts` | `1`/`0` override. Emits non-PII `[CINEMATCH_ROOM_OBS]` lines that feed the alerts in `docs/ops/alerts.md`. Keep enabled in Production. |
| `CINEMATCH_REALTIME_DIAGNOSTICS` | server-config | no | `src/lib/server/realtime/diagnostics.ts` | `1` adds per-attempt publisher diagnostics; incident use only. |
| `CINEMATCH_OUTBOX_POLL_MS` | server-config | no (1000) | `scripts/realtime-worker.ts` | Worker poll interval. |
| `CINEMATCH_SQLITE_PATH` | test-only | **must be unset** | `roomStore.ts` | Local SQLite file. Production refuses SQLite. |
| `CINEMATCH_ALLOW_LOCAL_SQLITE_IN_PROD` | test-only | **must be unset** | `roomStore.ts` | Offline E2E switch; setting it in production would bypass the durable-store fail-closed. |
| `CINEMATCH_ALLOW_LOCAL_REALTIME` | test-only | **must be unset** | `supabasePublisher.ts` | Only honoured with `NODE_ENV` development/test and a loopback URL. |
| `NODE_ENV` | platform | `production` | many | Folded at build time by `next build`. |
| `VERCEL` | platform | Vercel only | `requestOrigin.ts` | |
| `VERCEL_ENV` | platform | Vercel only | `metadata.ts` | `preview` forces `noindex` / `Disallow: /`. |
| `VERCEL_URL` | platform | Vercel only | `metadata.ts` | Never used as canonical outside `VERCEL_ENV=production`. |
| `VERCEL_PROJECT_PRODUCTION_URL` | platform | Vercel only | `metadata.ts` | Canonical fallback when `NEXT_PUBLIC_SITE_URL` is absent. |

## Vercel scoping rules

1. **Production environment:** every `server-secret` above, `NEXT_PUBLIC_SITE_URL`, realtime `public` values.
2. **Preview environment:** only `public` values that are not `NEXT_PUBLIC_SITE_URL`, plus synthetic
   or empty server values. **No production or staging credential, no `DATABASE_URL`, no
   `CINEMATCH_CAPABILITY_SECRET` of another environment.** A preview without a database therefore
   serves discovery but CineMatch room APIs return `DURABLE_STORE_UNCONFIGURED` (fail closed). This
   is intended; room qualification runs on the disposable local rehearsal and on the owner-gated
   staging workflow, not on previews.
3. **Development environment (Vercel CLI pulls):** synthetic values only.
4. Production deploys are promoted manually by the owner. CINE-028 adds no automatic production
   deployment and changes no DNS.

## Automated checks

| Check | Command | Gate |
| --- | --- | --- |
| Env inventory ↔ matrix, public/secret classes, client-file references, `.env.example` placeholders, preview robots/noindex | `npx vitest run tests/unit/cine028-env-matrix.test.ts` | CI `unit-tests` |
| No server secret in `.next/static` (sentinel build) | `npm run build` with sentinels, then `npm run test:bundle-secrets` | CI `build` |
| Canonical/robots behaviour on a production build | `tests/e2e/app-router-metadata.spec.ts` | CI `e2e-tests` |
