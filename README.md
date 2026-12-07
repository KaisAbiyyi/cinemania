# CineMatch 🎬

> **Real-Time Collaborative Movie Decision Engine**  
> *Transforming the agony of "what should we watch?" into a fast, unanimous group match.*

CineMatch is a modern movie decision and discovery platform built on **Next.js 16.4.5 (Turbopack)**, **Node.js 24 LTS**, **React 19**, and **Tailwind CSS v4**.

The repository powers two integrated pillars on **Vercel Serverless + Neon PostgreSQL + HTTP Adaptive Polling**:
1. **Discovery Catalog:** A high-performance movie & TV discovery catalog featuring 29 UI pages, secure server-side API route handlers on the Node.js runtime, a hardened server-only TMDB client (CINE-006), synthetic mock fixtures for offline development, and a multi-job automated CI pipeline (zero Docker Supabase dependency).
2. **Authoritative Collaborative Engine (CineMatch):** An authoritative server-side room coordinator backed by **Neon PostgreSQL** (`DATABASE_URL`), HMAC guest session capabilities (`CINEMATCH_CAPABILITY_SECRET`), frozen 2–5 player rosters, 20-title group decks, immutable confidential voting, unanimous consensus matching, and **HTTP Adaptive Polling** (2 s visible / 8 s hidden + immediate refresh after local mutations).

---

## 1. Product Contract & Target MVP Specifications (Planned Architecture)

The upcoming collaborative matching engine is governed by strict functional invariants designed to deliver fast, friction-free decisions without endless browsing:

- **Participant Capacity:** Strictly **2 to 5 participants** per room. Two members is the canonical pair use case; five is the upper bound for unanimous consensus.
- **Anonymous Guest Onboarding:** No login or OAuth friction required. Participants join via 6-character room codes or shareable links and receive cryptographically signed guest session capability tokens.
- **Host Authority & Roster Freeze:** The room creator controls lobby settings. Once the Host starts the voting round, the active participant roster is **frozen**; no mid-round joins or departures alter quorum.
- **Deterministic 20-Title Movie Deck:** Each round serves an identical, server-generated deck of 20 titles tailored to common group preferences.
- **Immutable Secret Voting:** Each participant casts exactly one immutable vote per movie: **LIKE** (accept) or **SKIP** (reject). Individual choices remain confidential until consensus to prevent group bias (CINE-020).
- **Unanimous Match Consensus:** A match is achieved if and only if **100% of the frozen roster** votes `LIKE` on a title. The first unanimous title triggers an instant celebration screen with watch provider details. If all 20 titles are exhausted without unanimous consensus, the room transitions to `NO_MATCH`.
- **Server Authority & Idempotency:** All state transitions and vote tallies are processed server-side with idempotency keys (`roomId:participantId:movieId`). Multi-tenant rooms are strictly isolated.

*Note: As of GH-120, production runs entirely on **Vercel Serverless + Neon PostgreSQL + HTTP Adaptive Polling** with zero Supabase runtime dependency and no external outbox worker VM.*

---

## 2. System Architecture & Topology

```mermaid
flowchart TD
    subgraph Client [Browser Tier]
        App[Next.js App Router UI]
        ReactQuery[TanStack React Query Cache]
        ThemeContext[Theme & Filter Context Providers]
    end

    subgraph Server [Next.js 16 Server / Node.js Serverless Functions]
        RSC[React Server Components / Dynamic Pages]
        RouteHandlers[27 API Route Handlers /api/* - Node.js Runtime]
        TMDBClient[Hardened TMDB Server Client src/services/tmdb-server-client.ts]
        GeoProxy[Geolocation Proxy /api/geolocation]
        YTProxy[YouTube Proxy /api/youtube]
    end

    subgraph External [External Services]
        TMDBAPI[(TMDB REST API v3 / v4 Bearer)]
        IPInfo[(ipinfo.io Geolocation)]
        YouTubeAPI[(Google YouTube Data API v3)]
    end

    subgraph Hermetic [Hermetic Offline Test Mode]
        MockInterceptor[Synthetic TMDB Mock Interceptor mock_tmdb.cjs]
    end

    subgraph TargetBackend [Production CineMatch Authority - Vercel + Neon]
        RoomEngine[Room Coordinator & Adaptive HTTP Polling /api/rooms/*]
        NeonDB[(Neon PostgreSQL Pooled Authority)]
    end

    App <--> RSC
    App <--> RouteHandlers
    ReactQuery <--> RouteHandlers
    RouteHandlers --> TMDBClient
    RouteHandlers --> GeoProxy
    RouteHandlers --> YTProxy

    TMDBClient -.->|Offline Dev & CI| MockInterceptor
    TMDBClient -->|Live Requests| TMDBAPI
    GeoProxy --> IPInfo
    YTProxy --> YouTubeAPI

    App <-->|HTTP Adaptive Polling 2s/8s| RoomEngine
    RoomEngine --> NeonDB
```

For complete technical specifications, data flows, and route tables, see the [System Architecture & Route Catalog](docs/architecture/system-overview.md).

---

## 3. Technology Stack & Runtime Matrix

| Component | Standardized Technology | Version / Requirement | Notes |
| :--- | :--- | :--- | :--- |
| **Runtime** | Node.js LTS | `24.x` | Pinned in `.nvmrc` and `package.json#engines` |
| **Package Manager**| npm | `>=10.0.0` (11.19.0 verified) | Sole canonical toolchain; `package-lock.json` v3 |
| **Framework** | Next.js | `16.4.5` (Turbopack) | Modernized in CINE-002; full React 19 support |
| **Frontend** | React / React DOM | `19.0.0` | React Server Components & Compiler compatibility |
| **Styling** | Tailwind CSS / PostCSS | `v4.x` | Modern token system with `@tailwindcss/postcss` |
| **UI Primitives** | Radix UI | Latest | Dialog, Popover, Select, Dropdown, Tabs |
| **Command Palette**| cmdk | `^1.1.1` | Native React 19 peer dependency resolution |
| **Date Primitives**| react-day-picker | `^9.14.0` | DayPicker v9 class mappings; zero date-fns peer conflict |
| **Data Fetching** | TanStack React Query | `^5.67.2` | Global QueryClient in `src/app/layout.tsx` |
| **HTTP Client** | Axios | `^1.8.2` | Server-side API client in `src/services/tmdbApi.ts` |
| **Icons** | Lucide React | `^0.479.0` | Accessible SVG icon library |

---

## 4. Developer Onboarding & Quickstart

Follow this deterministic walkthrough from a clean checkout:

### Step 1: Clone Repository and Check Prerequisites
Ensure you are using **Node.js 24 LTS** and **npm 10+**:
```bash
git clone https://github.com/KaisAbiyyi/cinemania.git
cd cinemania

# If using nvm (Node Version Manager):
nvm use
node -v # Should report v24.x
npm -v  # Should report 10.x or 11.x
```

### Step 2: Configure Environment Variables
Copy the documented environment template:
```bash
cp .env.example .env.local
```
*(See [Section 6](#6-environment-variables--omission-behavior) for offline execution if you do not have live TMDB credentials.)*

### Step 3: Install Dependencies (Clean Machine)
Always use `npm ci` for deterministic, clean installs matching `package-lock.json`:
```bash
npm ci
```
*Expected: 432 packages added cleanly with Exit Code 0 and zero peer dependency warnings.*

### Step 4: Run Verification Suite
Verify type safety, linting, and production compilation:
```bash
# 1. Typecheck across all 29 pages and 27 API handlers
npx tsc --noEmit

# 2. Run ESLint checks
npm run lint

# 3. Compile Next.js Turbopack production build
npm run build
```

### Step 5: Start Local Development Server
```bash
npm run dev
```
Open [http://localhost:3000](http://localhost:3000) in your browser.

---

## 5. Offline & Synthetic Developer Fixtures

New developers do **not** need live TMDB credentials or external API network access to run, test, and develop CineMatch features. *(Note: initial `npm ci` dependency installation requires npm registry access or a pre-populated local npm cache; once dependencies are installed, all application data flows, tests, and builds operate completely offline via synthetic mock fixtures.)* The repository includes a deterministic synthetic TMDB interceptor that provides realistic movies, genres, trending feeds, and streaming providers offline:

```bash
# Run Next.js with synthetic TMDB mock interception:
NODE_OPTIONS="--require ./docs/artifacts/cine-002/fixtures/mock_tmdb.cjs" npm run dev

# Or test production build with synthetic fixtures on port 3055:
NODE_OPTIONS="--require ./docs/artifacts/cine-002/fixtures/mock_tmdb.cjs" npx next start -p 3055
```

When active, the interceptor intercepts outbound requests to `api.themoviedb.org`, serving replayable fixtures and recording network telemetry in `docs/artifacts/cine-002/fixtures/request-logs.json`.

---

## 6. Production Deployment (Vercel + Neon PostgreSQL) & Environment Variables

Production runs 100% on **Vercel Serverless Functions** + **Neon PostgreSQL** with **HTTP Adaptive Polling** (no Supabase project or external outbox worker VM required). See [docs/ops/production-env-matrix.md](docs/ops/production-env-matrix.md) and [docs/ops/runbook-deploy-rollback-dr.md](docs/ops/runbook-deploy-rollback-dr.md) for the complete operational runbook.

### Applying Database Migrations to Neon

Run the idempotent migration runner (`scripts/db/migrate-neon.cjs`) against your Neon `DATABASE_URL` before deploying a release with new schema changes. The runner automatically provisions minimal compatibility roles/schemas (`anon`, `authenticated`, `service_role`, `auth`, `realtime`) on blank Neon databases and tracks applied SHA-256 checksums in `public.schema_migrations`:

```bash
# 1. Inspect pending migrations without modifying the database (read-only):
DATABASE_URL="postgresql://neondb_owner:<password>@<ep-host>.aws.neon.tech/neondb?sslmode=require" \
  npm run db:migrate -- --dry-run

# 2. Apply migrations 001–006 atomically (requires explicit host confirmation guard):
DATABASE_URL="postgresql://neondb_owner:<password>@<ep-host>.aws.neon.tech/neondb?sslmode=require" \
  npm run db:migrate -- --confirm-host=<ep-host>.aws.neon.tech
```

### Required Production Environment Variables

Never commit real secrets to version control. Configure these variables in Vercel **Production** (keep `DATABASE_URL` and `CINEMATCH_CAPABILITY_SECRET` unset on Preview deployments):

| Identifier | Scope | Required in Production | Default / Fallback | Notes |
| :--- | :---: | :---: | :--- | :--- |
| `DATABASE_URL` | Server Secret | **Yes (Hard Fail)** | SQLite in local dev only | Neon pooled PostgreSQL URI (`?sslmode=require`). Uses standard system CA TLS. |
| `CINEMATCH_CAPABILITY_SECRET` | Server Secret | **Yes (Hard Fail)** | Dev fallback only | 32-byte HMAC secret for guest session cookies and rate-limit buckets. |
| `TMDB_API_RAT` | Server Secret | Yes (Live) | `undefined` | TMDB v4 Bearer token. Bypassed in offline mock fixture mode. |
| `YOUTUBE_API_KEY` | Server Secret | Yes (Trailers) | `undefined` | Route `/api/youtube` returns HTTP 500 if omitted. |
| `IPINFO_TOKEN` | Server Secret | Yes (Region) | Localhost `US` fallback | Required for external IP region detection in `/api/geolocation`. |
| `NEXT_PUBLIC_SITE_URL` | Public | **Yes (Production)** | `undefined` | Canonical origin (`https://<domain>`). Leave unset on Vercel Preview. |
| `NEXT_PUBLIC_TMDB_POSTER_URL` | Public | Optional | `https://image.tmdb.org/t/p` | TMDB CDN base URL for posters. |
| `NEXT_PUBLIC_IMAGE_BASE_URL` | Public | Optional | `https://image.tmdb.org/t/p` | TMDB CDN base URL for backdrops. |

---

## 7. Reconciled Route Catalog Summary

The application provides **29 UI Pages** and **27 API Route Handlers** (total 56 routable endpoints):

- **UI Pages (29 routes):**
  - Discovery & Catalogs: `/`, `/movie`, `/tv`, `/trending`, `/search`
  - Releases & Classifications: `/movie/now-playing`, `/movie/top-rated`, `/movie/upcoming`, `/tv/airing-today`, `/tv/on-tv`, `/tv/top-rated`
  - Dynamic Media & Credits: `/movie/[slug]`, `/tv/[slug]`, `/person/[slug]`, plus `/cast`, `/images`, `/reviews`, `/videos` sub-routes
  - Taxonomies: `/genre/[slug]`, `/genre/[slug]/movie`, `/genre/[slug]/tv`, `/keyword/[slug]`, `/keyword/[slug]/movie`, `/keyword/[slug]/tv`
- **API Handlers (27 routes):**
  - Discovery & Search: `/api/media`, `/api/media/trending`, `/api/genres`, `/api/languages`, `/api/keywords`, `/api/search/*` (keyword, movie, person, tv)
  - Detail Metadata: `/api/media/[id]/*` (credits, images, keywords, recommendations, release_dates, reviews, similar, videos)
  - Person Metadata: `/api/person/[id]/*` (details, combined_credits, images)
  - Integration Proxies: `/api/providers/*` (streaming provider catalogs), `/api/geolocation` (IP region), `/api/youtube` (trailers)

*Refer to [docs/architecture/system-overview.md](docs/architecture/system-overview.md) for the complete path and method table.*

---

## 8. Package Scripts & Verification Matrix

All commands match `package.json` and are verified against clean checkouts:

| Command | Purpose | Verification Standard |
| :--- | :--- | :--- |
| `npm ci` | Clean dependency install | Exit 0; 432 packages deterministically installed |
| `npx tsc --noEmit` | TypeScript typecheck | Exit 0; 0 errors across 56 endpoints |
| `npm run lint` | ESLint flat config audit | Exit 0 |
| `npm run typecheck` | TypeScript typecheck (`tsc --noEmit`) | Exit 0 |
| `npm test` | Vitest unit & integration suite | Exit 0 |
| `npm run db:migrate -- --dry-run` | Neon PostgreSQL idempotent migration runner | Inspects/applies `001`–`006` with `--confirm-host` guard |
| `npm run test:cine028:migrations` | Disposable PostgreSQL migration & rollback rehearsal | Exit 0 |
| `npm run build` | Next.js Turbopack production build | Exit 0 |
| `npm run test:bundle-secrets` | Client bundle secret leak gate | Exit 0 (zero secrets in `.next/static`) |
| `npm run dev` | Local development server | Runs Turbopack on `http://localhost:3000` |
| `npm run start` | Production server | Serves compiled `.next` build |

---

## 9. Architecture Decision Records (ADRs)

Key architectural decisions are documented under `docs/adr/`:

- [ADR-001: Modernization to Next.js 16, Canonical npm Toolchain & Node 24 LTS](docs/adr/ADR-001-modern-stack-and-toolchain.md) — Rationale for Next.js 16.4.5, npm standardization, DayPicker v9, cmdk v1.1.1, and cloud parity.
- [ADR-002: CineMatch Product Contract, Room Architecture & Voting Consensus](docs/adr/ADR-002-cinematch-product-contract-and-room-architecture.md) — 2–5 participant bounds, frozen roster, 20-title deck, unanimous consensus algorithm, and hermetic mock fixtures.
- [Package Manager & CI Cache Guidance](docs/caching-and-package-manager.md) — GitHub Actions caching strategies and Vercel build container specifications.
- [CINE-001 Baseline Regression Audit](docs/audits/CINE-001-baseline-report.md) — Historical baseline defect analysis and inventory reconciliation.

---

## 10. Foundation History & Release Milestones

- **CINE-001 (Baseline Audit & Defect Snapshot):** Documented clean install defects, reconciled inventory (29 pages, 27 API routes, 5 env variables), and established non-negotiable governance fences ([PR #33](https://github.com/KaisAbiyyi/cinemania/pull/33)).
- **CINE-002 (Next.js 16.4.5 Modernization):** Upgraded Next.js to 16.4.5, mitigated React Server Components CVEs, resolved React 19 peer dependencies, and established visual/HTTP evidence baseline ([PR #35](https://github.com/KaisAbiyyi/cinemania/pull/35), [PR #36](https://github.com/KaisAbiyyi/cinemania/pull/36)).
- **CINE-003 (Canonical Toolchain & Reproducibility):** Standardized on `npm`, eliminated `bun.lock`, pinned Node 24 LTS, committed `vercel.json` for cloud build parity, and documented CI caching ([PR #34](https://github.com/KaisAbiyyi/cinemania/pull/34)).
- **CINE-005 (README, ADRs & Developer Onboarding):** Replaced starter documentation with comprehensive architecture, setup guide, route catalogs, `.env.example`, ADR-001/002, and offline synthetic fixture workflows ([PR #37](https://github.com/KaisAbiyyi/cinemania/pull/37)).

---

## 11. Governance & Agent Execution Contract

All development in this repository is strictly governed by the [CineMatch Agent Execution Contract](AGENTS.md):

- **No Unverified Claims:** An agent's confident statement is never evidence. Concrete command outputs, exit codes, git SHAs, and linked artifacts are mandatory.
- **Durable Evidence Receipts:** Every task must publish a formal `Evidence Receipt` and `Implementation Summary` citing exact pinned commit SHAs.
- **Zero Secret Leakage:** Never commit secrets, tokens, cookies, or real `.env` files.
- **Strict Scope Boundaries:** Tasks only modify files within their declared resource lock scope. Product decisions outside the task issue contract are forbidden.
