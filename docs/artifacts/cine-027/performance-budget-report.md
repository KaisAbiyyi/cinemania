# CINE-027 — Next.js Performance Budget & Observability Report

- **Task / Issue:** CINE-027 ([#29](https://github.com/KaisAbiyyi/cinemania/issues/29))
- **Baseline SHA (`before`):** `3e1de45029e34a409281d4a78cdaecb17654f799` (`origin/main`)
- **Profiled After SHA (`after-profile.json`):** `b50a7018e985aa344523950f512893c1e3d109d3` (captured on AC power; subsequent review follow-up commit adds only null-safe Hero URL guards, removes `sizes="80px"` from desktop-only `HeroMiniCarouselImage`, hardens `perfBudget.ts`/`profile.cjs`, and aligns report methodology without modifying measured runtime hot paths)
- **Raw artifacts:**
  - Before profile (untouched baseline): [`docs/artifacts/cine-027/before-profile.json`](./before-profile.json)
  - After profile (post-optimization): [`docs/artifacts/cine-027/after-profile.json`](./after-profile.json)
  - Reproducible profiler script: [`scripts/cine027/profile.cjs`](../../../scripts/cine027/profile.cjs)
  - Bundle inventory script: [`scripts/cine027/bundle-report.cjs`](../../../scripts/cine027/bundle-report.cjs)

## 1. Lab Environment & Methodology

- **Build & runtime:** Production Next.js `16.4.5` (Turbopack), `next build` + `next start` (`NODE_ENV=production`).
- **Toolchain & host:** Node `v24.22.3`, npm `11.11.1`, Lighthouse `13.7.0`, Playwright Chromium `chrome.exe`, Windows x64, 24 logical CPUs (`13th Gen Intel(R) Core(TM) i7-13700HX`), `15.7 GB` RAM.
- **Mobile device profile:** `390x844`, `deviceScaleFactor=3`, simulated mobile network & 4x CPU throttling (`--form-factor=mobile --throttling-method=simulate`), **3 cold runs + 3 warm runs (`--disable-storage-reset`)** per route. Note: Lighthouse CLI spawns a fresh Chrome profile per invocation, so Lighthouse warm runs measure *warm server / cold browser profile* (stricter than a warmed HTTP cache); true warm browser HTTP cache is measured in Playwright Chromium `webVitals.warm` runs (reusing a warmed `BrowserContext`).
- **Web Vitals & INP lab:** Playwright Chromium mobile context (`390x844`, `isMobile: true`, `hasTouch: true`), **3 cold + 3 warm runs** per route (`/`, `/cinematch/room`, and authenticated `/cinematch/room/[roomId]`).
- **Offline determinism:** TMDB upstream calls mocked deterministically via `tests/fixtures/mock-tmdb.cjs`; local SQLite authority store (`CINEMATCH_ALLOW_LOCAL_SQLITE_IN_PROD=true`) with `VERCEL=1` and `CINEMATCH_APP_ORIGIN` preserving production CSRF and rate-limit middleware untouched.
- **Synthetic concurrency load:** `100 rooms × 5 guests` (`500` synthetic guests, `20` concurrent rooms, `1,100` state-changing API calls: `create`, `4× join`, `start`, `5× LIKE vote` → unanimous `MATCHED`), recording per-event ISO timestamps and `p50`/`p95`/`p99`/`max` latencies.

## 2. Before vs. After Results

### 2.1 Lighthouse Mobile (`3 cold + 3 warm`)

| Route | Metric | CINE-027 Target | Before (`3e1de450`) | After | Verdict |
|---|---|---:|---:|---:|---|
| `/` (Discovery) | Performance Score (6 runs) | `>= 90` | `24, 44, 43 \| 26, 24, 67` (med `34.5`) | `100, 100, 100 \| 100, 100, 96` (med `100`, min `96`) | **PASS** |
| `/` (Discovery) | LCP (ms) | `<= 2,500` | `950–5,921` (med `5,229`) | `902–907` (med `904`, max `907`) | **PASS** (see §5 lab caveat) |
| `/` (Discovery) | CLS | `<= 0.1` | `0.0167–0.3302` (med `0.3033`) | `0.0100` (all 6 runs) | **PASS** |
| `/` (Discovery) | TBT (ms) | — | `592–10,529` (med `8,337`) | `48–215` (med `67`) | Improved (`-99.2%`) |
| `/` (Discovery) | Bootup Time (ms) | — | med `5,115` | med `653.5` | Improved (`-87.2%`) |
| `/cinematch/room` | Performance Score (6 runs) | `>= 90` | `54, 46, 49 \| 46, 49, 69` (med `49`) | `99, 99, 99 \| 94, 98, 99` (med `99`, min `94`) | **PASS** |
| `/cinematch/room` | LCP (ms) | `<= 2,500` | `915–921` (med `917`) | `902–905` (med `902.5`, max `905`) | **PASS** |
| `/cinematch/room` | CLS | `<= 0.1` | `0.7618` (all 6 runs) | `0.0088` (all 6 runs) | **PASS** (`-98.8%`) |
| `/cinematch/room` | TBT (ms) | — | `333–4,060` (med `1,859.5`) | `97–296` (med `130`) | Improved (`-93.0%`) |
| `/cinematch/room` | Bootup Time (ms) | — | med `1,686.5` | med `406` | Improved (`-75.9%`) |

### 2.2 Chromium Mobile Web Vitals, INP & Network (`3 cold + 3 warm`)

| Route | Metric | CINE-027 Target | Before (`3e1de450`) | After | Verdict |
|---|---|---:|---:|---:|---|
| `/` (Discovery) | INP (max across 6 runs) | `<= 200 ms` | `56 ms` | `16 ms` | **PASS** |
| `/` (Discovery) | TTFB (median) | — | `10 ms` | `2 ms` | Improved |
| `/` (Discovery) | Initial `/api/*` requests | — | `10` | `4` | Improved (`-60%`) |
| `/cinematch/room` | INP (max across 6 runs) | `<= 200 ms` | `48 ms` | `16 ms` | **PASS** |
| `/cinematch/room` | TTFB (median) | — | `8 ms` | `3 ms` | Improved |
| `/cinematch/room/[roomId]` | CLS (max across 6 runs) | `<= 0.1` | `0.4657` | `0.0000` | **PASS** |
| `/cinematch/room/[roomId]` | TTFB (median) | — | `143 ms` | `16 ms` | Improved |

### 2.3 Client Bundle Inventory (`.next/static/chunks`)

| Artifact | Before (`3e1de450`) | After | Delta |
|---|---:|---:|---:|
| JS chunks | `51` | `51` | `0` |
| JS total raw bytes | `1,898,065 B` | `1,837,747 B` | `-60,318 B` (`-3.18%`) |
| JS total gzip bytes | `582,944 B` | `566,324 B` | `-16,620 B` (`-2.85%`) |
| CSS chunks | `1` | `1` | `0` |
| CSS total raw / gzip bytes | `98,237 B` / `17,254 B` | `98,398 B` / `17,234 B` | `+161 B` / `-20 B` |

### 2.4 Synthetic Load (`100 rooms × 5 guests`, `1,100` state transitions)

| Metric | CINE-027 Target | Before (`3e1de450`) | After | Verdict |
|---|---:|---:|---:|---|
| Rooms reaching unanimous `MATCHED` | `100 / 100` | `100 / 100` | `100 / 100` | **PASS** |
| Synthetic error rate | `<= 1%` | `0%` (`0 / 1,100`) | `0%` (`0 / 1,100`) | **PASS** |
| All state-events `p95` | `<= 2,000 ms` | `1,111.85 ms` | `681.24 ms` | **PASS** (SQLite host variance — see §5.2) |
| All state-events `p50` / `p99` | — | `722.05 ms` / `1,231.91 ms` | `421.73 ms` / `837.14 ms` | Measured (SQLite — see §5.2) |
| `vote` `p95` | — | `1,088.41 ms` | `692.52 ms` | Measured (SQLite — see §5.2) |
| `start` `p95` | — | `1,182.77 ms` | `699.24 ms` | Measured (SQLite — see §5.2) |
| Total wall time (`100` rooms) | — | `15,358 ms` | `9,096 ms` | Measured (SQLite — see §5.2) |
| Peak in-flight requests | — | `86` | `90` | Measured |

## 3. Root Causes Addressed & Changes Made

1. **Eliminated mobile hydration layout shift (`CLS 0.7618 → 0.0088` on `/cinematch/room`, `0.4657 → 0.0000` on `/cinematch/room/[roomId]`, `0.3033 → 0.0100` on `/`):**
   - `src/components/layout/AppShell.tsx`: replaced JS `useIsMobile()` inline `left` calculation (which defaulted to desktop `256px` during SSR and snapped to `0px` on mobile hydration) with pure responsive Tailwind classes (`left-0 md:left-[var(--sidebar-width)]` / `md:left-[var(--sidebar-width-icon)]`), plus React Query `gcTime: 5m` and `refetchOnWindowFocus: false` (preserving default `staleTime: 0` SWR revalidation on back/forward navigation).
   - `src/feature/home/hero/HeroSection.tsx`: kept `<HeroSearchBar />` anchored inside `<Card>` during loading so search bar height never shifts.
2. **Eliminated `HeroSearchBar` SSR bailout (`/` LCP `5,229 ms` baseline / `3,492 ms` post-v1 → `904 ms` median, `902–907 ms` range):**
   - `src/feature/home/hero/HeroSearchBar.tsx`: removed top-level `useSearchParams()` (which caused Next.js static prerender bailout at `<Suspense>`), synced optional `?q=` inside `useEffect`, and rendered the progressive `<form action="/search" method="GET">` with `<Input name="q" ...>` directly on SSR.
3. **Cut homepage initial client work, API burst, and image contention (`/` TBT median `8,337 ms → 67 ms` [`48–215 ms` range], `/api/*` calls `10 → 4`):**
   - `src/feature/media/components/MediaScrollableList.tsx` & `src/app/page.tsx`: added opt-in `deferUntilVisible` (`IntersectionObserver`, `250px` rootMargin) on below-the-fold homepage carousels.
   - `src/feature/home/hero/HeroSection.tsx`, `HeroBackground.tsx`, `HeroMediaInfo.tsx`, `HeroMiniCarousel.tsx`, `HeroMiniCarouselImage.tsx`: dynamically imported desktop-only `HeroMiniCarousel` (`ssr: false`) gated on `(min-width: 1024px)`, right-sized hero images (`/w1280/` with `sizes="100vw" priority fetchPriority="high"`, mini carousel `/w185/` at `80×120` using DPR descriptors without `sizes`), added null-safe `/placeholder.jpg` fallbacks for missing `backdrop_path`/`poster_path`, and removed blocking skeleton waterfall in `HeroMediaInfo`.
   - `src/feature/media/components/MediaCard.tsx` & `src/feature/genre/hooks/useGenre.ts`: removed `priority` from 30+ below-the-fold cards, added `loading="lazy"` with compact fixed-width dimensions (`160×240` / `208×320`, preserving `1x`/`2x` DPR descriptors), replaced `date-fns` formatting with cached `Intl.DateTimeFormat`, and disabled unused genre fetches in horizontal layout.
   - `next.config.ts`: added `experimental.optimizePackageImports` (`lucide-react`, `date-fns`, Radix UI packages) and `images.formats: ["image/avif", "image/webp"]`. No `force-dynamic` or cross-user caching was introduced (`/` and `/cinematch/room` remain statically prerendered `○`).
4. **Added non-PII room latency/concurrency observability & fail-closed budget evaluator:**
   - `src/lib/server/observability/roomMetrics.ts`: wraps all 12 room API endpoints (`src/app/api/rooms/**`), tracks live `inFlight`/`peakInFlight` concurrency and bounded latency percentiles, and emits single-line `[CINEMATCH_ROOM_OBS]` JSON containing only fixed enums (`op`, `outcome`), HTTP `status`, `ms`, concurrency counters, and optional per-process salted 8-hex room token (`r`) from `roomToken()`. Never logs room IDs, room codes, display names, cookies, tokens, IPs, or error stacks.
   - `src/lib/server/observability/perfBudget.ts`: fail-closed `evaluatePerformanceBudget()` enforcing CINE-027 thresholds and rejecting missing/`NaN`/`Infinity`/negative/non-number inputs.
5. **Reduced PostgreSQL sequential SQL round-trips inside `FOR UPDATE` room transactions:**
   - `src/lib/server/room/postgresRoomRepository.ts`: batched `round_participants`, `candidates` (20 rows → 1 parameterized `INSERT`), and `room_events` (`ROSTER_FROZEN` + `ROUND_STARTED` → 1 `INSERT`) in `startLobbyRoundWithClient` and `retryRoundWithClient`; memoized positive-only authority schema probes per repository instance; and eliminated 2 duplicate post-insert `SELECT`s in `recordVoteCoreWithClient` while preserving all authority, lock, and quorum invariants.

## 4. Non-PII Observability Sample (Captured from Production `next start`)

```text
[CINEMATCH_ROOM_OBS] {"op":"create","status":201,"outcome":"ok","ms":42.16,"inFlight":0,"peakInFlight":1,"opInFlight":0,"opPeakInFlight":1,"r":"4b38f2a6"}
[CINEMATCH_ROOM_OBS] {"op":"snapshot","status":200,"outcome":"ok","ms":1.55,"inFlight":0,"peakInFlight":1,"opInFlight":0,"opPeakInFlight":1,"r":"4b38f2a6"}
```

## 5. Documented Exceptions, Lab Limitations & Scope Boundaries

1. **Offline deterministic TMDB image stub caveat on `/` LCP:** In the offline lab (`tests/fixtures/mock-tmdb.cjs`), `image.tmdb.org` requests return a deterministic `1×1` PNG stub, so Lighthouse's LCP candidate on `/` is the SSR-rendered search input placeholder (`902–907 ms`, median `904 ms`). In live production with full-resolution TMDB `/w1280/` backdrop photos, real-world LCP will additionally include external TMDB CDN image delivery time (mitigated by `/w1280/` sizing, `priority`, `fetchPriority="high"`, `sizes="100vw"`, and AVIF/WebP negotiation).
2. **Local SQLite authority store vs. hosted Postgres/Supabase staging & attribution:** The `100×5` synthetic load benchmark ran against a real `next build` + `next start` production server backed by the local SQLite authority store (no hosted Supabase staging dispatch was performed, respecting owner gate). Because this PR adds SQL batching only to `PostgresRoomRepository` (no SQLite hot-path changes), the observed local SQLite latency delta (`1,111.85 ms → 681.24 ms`) reflects host/OS page-cache variance rather than a code speedup, and the `[CINEMATCH_ROOM_OBS]` sample lines report `peakInFlight: 1` because synchronous `node:sqlite` serializes handlers on the Node event loop. PostgreSQL multi-row batching and schema-probe memoization in `PostgresRoomRepository` were verified via unit tests (`tests/unit/cine027-postgres-batching.test.ts`) and CI `Local Supabase Realtime Qualification` (real local Postgres); hosted Postgres end-to-end latency profiling requires a separate owner-authorized staging run.
3. **Lighthouse warm-run profile semantics:** Lighthouse CLI launches a fresh Chrome profile per invocation, so the 3 warm Lighthouse runs (`--disable-storage-reset`) measure *warm server / cold browser profile* (which is stricter than a warmed browser cache). True warm browser HTTP cache behavior is measured in `webVitals.warm` using a reused Playwright `BrowserContext`.
4. **No domain or security relaxations:** Matching engine rules, unanimous quorum, server authority, CSRF/rate-limit middleware, HttpOnly cookie rules, TMDB policy, and static/dynamic route boundaries were preserved untouched.
