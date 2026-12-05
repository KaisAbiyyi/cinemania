# CINE-028 Stage A artifacts (non-PII)

Produced locally by the implementor on Windows 11, Node v24.22.3, PostgreSQL 18.0 (disposable
`initdb` cluster, 127.0.0.1 only, removed after each run), Next.js 16.4.5 production build
(`next build` + 2 × `next start`, `NODE_ENV=production`). No real credential was used: database
trust auth on a throwaway cluster, per-run random capability secret, synthetic provider key, a
local stub Realtime provider and a hermetic 20-title TMDB preload that blocks all outbound traffic.

| File | Command | Verdict |
| --- | --- | --- |
| `migration-rehearsal.json` / `.stdout.txt` | `node scripts/cine028/migration-rehearsal.cjs --out docs/artifacts/cine-028/migration-rehearsal.json` | PASS |
| `runtime-rehearsal.json` / `.stdout.txt` | `npm run build && node scripts/cine028/runtime-rehearsal.cjs --out docs/artifacts/cine-028/runtime-rehearsal.json` | PASS |

The same scripts run on GitHub-hosted Ubuntu in the CI job `cine028-ops-rehearsal`, which uploads
`cine028-ops-rehearsal` reports for the exact PR head. Exact-head qualification is the CI run, not
these local files (they were produced from the working tree that became the PR's first commit).

Not covered here (owner-gated, see `docs/ops/runbook-deploy-rollback-dr.md`): hosted staging smoke,
hosted migrations, Vercel promotion, real Supabase Realtime delivery (covered separately by the
CI `local-supabase-realtime` job with a real Realtime container), backup/PITR restore.
