# CineMatch production environment matrix (CINE-028 / GH-120)

Source of truth for every environment variable the application and operational scripts read.
`tests/unit/cine028-env-matrix.test.ts` parses the table below and fails when code reads a variable
that is not listed, when a `NEXT_PUBLIC_*` variable is not classed `public`, when a server secret is
referenced from a `"use client"` file, when any Supabase variable is required in production, or when
`.env.example` carries a non-placeholder secret value. The production build is additionally gated by
`npm run test:bundle-secrets` (CI `build` job), which builds with synthetic sentinel secrets and
fails if any of them appears in `.next/static`.

Values are never written here, in issues, in PRs or in artifacts. Names only.

## Production runtime summary (Vercel + Neon PostgreSQL + HTTP Adaptive Polling)

Production requires **zero Supabase projects, zero Supabase credentials, and zero external outbox worker processes**:

- **Required Secrets (Server-Only):** `DATABASE_URL`, `CINEMATCH_CAPABILITY_SECRET`, `TMDB_API_RAT`, `YOUTUBE_API_KEY`, `IPINFO_TOKEN`
- **Public Config (`NEXT_PUBLIC_*`):** `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_TMDB_POSTER_URL`, `NEXT_PUBLIC_IMAGE_BASE_URL`

## Classes

| Class | Meaning | Where it may live |
| --- | --- | --- |
| `public` | Inlined into the browser bundle at build time (`NEXT_PUBLIC_*`). Must never be a secret. | Vercel Production + Preview, `.env.example` real defaults allowed |
| `server-secret` | Credential. Server runtime only; never `NEXT_PUBLIC_`, never in client files, never logged. | Vercel **Production** only. **Preview-forbidden.** |
| `server-config` | Non-secret server setting. | Any server environment |
| `platform` | Set by Node/Next/Vercel; do not set by hand. | n/a |
| `test-only` | Rehearsal/CI switches. Must be unset in Production. | CI, local, disposable rehearsal |

## Matrix

| Name | Class | Required in production | Read by | Notes |
| --- | --- | --- | --- | --- |
| `DATABASE_URL` | server-secret | **yes, hard fail** | `src/lib/server/room/roomStore.ts`, `scripts/db/migrate-neon.cjs` | Shared Neon PostgreSQL pooled connection URI (`?sslmode=require`). Uses standard system CA TLS (`rejectUnauthorized: true`) on `*.neon.tech`. Without it production fails closed (`DURABLE_STORE_UNCONFIGURED`). |
| `CINEMATCH_CAPABILITY_SECRET` | server-secret | **yes, hard fail** | `src/lib/server/auth/guestCapability.ts` | HMAC key for guest capability cookies and rate-limit bucket keys. ≥16 bytes (use 32 random bytes). Production throws `CAPABILITY_SECRET_MISSING` without it. **Must be identical on every app instance of one environment** (cookies minted on instance A are verified on instance B: rehearsed by `scripts/cine028/runtime-rehearsal.cjs`). **Must differ between Production, staging and any preview.** Rotation invalidates every live guest session (all rooms lose access); rotate only in a maintenance window. |
| `TMDB_API_RAT` | server-secret | yes | `src/services/tmdbApi.ts` | TMDB v4 read token. Missing → upstream 401 on discovery. |
| `YOUTUBE_API_KEY` | server-secret | yes (trailers) | `src/app/api/youtube/route.ts` | Missing → HTTP 500 on the trailer proxy only. |
| `IPINFO_TOKEN` | server-secret | yes (region) | `src/app/api/geolocation/route.ts` | Missing → fallback region for external IPs fails (500). |
| `NEXT_PUBLIC_SITE_URL` | public | **yes for Production** | `src/lib/metadata.ts`, `src/app/robots.ts` | Canonical origin (`https://<production-domain>`). Drives `metadataBase`, canonical links and `robots.txt` `Host`. Placeholder hosts (`example.com`, `cinemania.com`, `yourdomain.com`) are rejected. **Do not set it on Preview**: previews stay `noindex` + `Disallow: /` from `VERCEL_ENV=preview` regardless. |
| `NEXT_PUBLIC_TMDB_POSTER_URL` | public | no (default) | images, `next.config.ts` | Default `https://image.tmdb.org/t/p`. |
| `NEXT_PUBLIC_IMAGE_BASE_URL` | public | no (default) | images, `next.config.ts` | Default `https://image.tmdb.org/t/p`. |
| `CINEMATCH_PG_POOL_MAX` | server-config | no | `roomStore.ts` | 1–10. Defaults to 10 on Neon/standard PostgreSQL (2 on legacy Supabase session pooler). |
| `CINEMATCH_APP_ORIGIN` | server-config | self-hosted only | `src/lib/server/auth/requestOrigin.ts` | Exact public origin behind a TLS terminator. On Vercel leave unset (`VERCEL=1` derives `https://<host>`). |
| `CINEMATCH_ROOM_OBSERVABILITY` | server-config | no (on in production) | `src/lib/server/observability/roomMetrics.ts` | `1`/`0` override. Emits non-PII `[CINEMATCH_ROOM_OBS]` lines that feed the alerts in `docs/ops/alerts.md`. Keep enabled in Production. |
| `CINEMATCH_REALTIME_DIAGNOSTICS` | server-config | no (legacy) | `src/lib/server/realtime/diagnostics.ts` | Legacy publisher diagnostics; unused in HTTP polling production. |
| `CINEMATCH_OUTBOX_SCHEMA` | server-config | no (legacy) | `scripts/realtime-worker.ts` | Legacy outbox worker schema; unused in HTTP polling production. |
| `CINEMATCH_OUTBOX_POLL_MS` | server-config | no (legacy) | `scripts/realtime-worker.ts` | Legacy outbox worker interval; unused in HTTP polling production. |
| `SUPABASE_PG_HOST` | server-config | no (legacy) | `roomStore.ts` | Legacy Supabase PG fallback; unset in Neon production. |
| `SUPABASE_PG_PORT` | server-config | no (legacy) | `roomStore.ts` | Legacy Supabase PG port; unset in Neon production. |
| `SUPABASE_PG_USER` | server-config | no (legacy) | `roomStore.ts` | Legacy Supabase PG user; unset in Neon production. |
| `SUPABASE_PG_PASSWORD` | server-secret | no (legacy) | `roomStore.ts` | Legacy Supabase PG password; unset in Neon production. |
| `SUPABASE_PG_DATABASE` | server-config | no (legacy) | `roomStore.ts` | Legacy Supabase PG database; unset in Neon production. |
| `SUPABASE_PG_SSLMODE` | server-config | no (legacy) | `roomStore.ts` | Legacy Supabase PG TLS mode; unset in Neon production. |
| `SUPABASE_URL` | server-config | no (legacy) | `roomStore.ts`, `scripts/realtime-worker.ts` | Legacy optional broadcaster URL; unset in HTTP polling production (dispatch is a silent no-op). |
| `SUPABASE_SECRET_KEY` | server-secret | no (legacy) | `roomStore.ts`, `scripts/realtime-worker.ts` | Legacy optional broadcaster secret; unset in HTTP polling production. |
| `SUPABASE_JWT_SECRET` | server-secret | no (legacy) | `src/lib/server/auth/roomAuth.ts` | Legacy JWT helper only; `/api/rooms/[roomId]/realtime-token` returns `410 Gone` without requiring it. |
| `CINEMATCH_SQLITE_PATH` | test-only | **must be unset** | `roomStore.ts` | Local SQLite file. Production refuses SQLite. |
| `CINEMATCH_ALLOW_LOCAL_SQLITE_IN_PROD` | test-only | **must be unset** | `roomStore.ts` | Offline E2E switch; setting it in production would bypass the durable-store fail-closed. |
| `CINEMATCH_ALLOW_LOCAL_REALTIME` | test-only | **must be unset** | `supabasePublisher.ts` | Only honoured with `NODE_ENV` development/test and a loopback URL. |
| `NODE_ENV` | platform | `production` | many | Folded at build time by `next build`. |
| `VERCEL` | platform | Vercel only | `requestOrigin.ts` | |
| `VERCEL_ENV` | platform | Vercel only | `metadata.ts` | `preview` forces `noindex` / `Disallow: /`. |
| `VERCEL_URL` | platform | Vercel only | `metadata.ts` | Never used as canonical outside `VERCEL_ENV=production`. |
| `VERCEL_PROJECT_PRODUCTION_URL` | platform | Vercel only | `metadata.ts` | Canonical fallback when `NEXT_PUBLIC_SITE_URL` is absent. |

## Vercel scoping rules

1. **Production environment:** the 5 required `server-secret` variables (`DATABASE_URL`, `CINEMATCH_CAPABILITY_SECRET`, `TMDB_API_RAT`, `YOUTUBE_API_KEY`, `IPINFO_TOKEN`) plus `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_TMDB_POSTER_URL`, and `NEXT_PUBLIC_IMAGE_BASE_URL`. No Supabase variables are required or configured.
2. **Preview environment:** only `public` values that are not `NEXT_PUBLIC_SITE_URL`, plus synthetic
   or empty server values. **No production or staging credential, no `DATABASE_URL`, no
   `CINEMATCH_CAPABILITY_SECRET` of another environment.** A preview without a database therefore
   serves discovery but CineMatch room APIs return `DURABLE_STORE_UNCONFIGURED` (fail closed). This
   is intended; room qualification runs on the disposable local rehearsal, not on previews.
3. **Development environment (Vercel CLI pulls):** synthetic values only.
4. Production deploys are promoted manually by the owner. No automatic production deployment or DNS changes.

## Automated checks

| Check | Command | Gate |
| --- | --- | --- |
| Env inventory ↔ matrix, zero Supabase required in prod, public/secret classes, client-file references, `.env.example` placeholders, preview robots/noindex | `npx vitest run tests/unit/cine028-env-matrix.test.ts` | CI `unit-tests` |
| No server secret in `.next/static` (sentinel build, zero Supabase sentinels required) | `npm run build` with sentinels, then `npm run test:bundle-secrets` | CI `build` |
| Canonical/robots behaviour on a production build | `tests/e2e/app-router-metadata.spec.ts` | CI `e2e-tests` |
