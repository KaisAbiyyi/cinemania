# CINE-029 Artifacts (Non-PII, Sanitized)

Produced on `2026-12-06` UTC by **Antigravity · Gemini 4 Neon (High)** (session `aaded91f-8c87-4e69-8e7c-c12e074f0fac`) against `KaisAbiyyi/cinemania` at exact `origin/main` SHA `a5211dd63d372ba127d8a74d8189ac15633ae284` (compared against CINE-001 historical baseline `a7b93e9b44d56ea50bb877ef47660e8bb021d358`).

No real credentials, cookies, tokens, or PII are contained in any artifact below.

| Artifact | Purpose | Source / Reproduction |
| --- | --- | --- |
| [`task-scorecard.json`](./task-scorecard.json) | Complete machine-readable provenance, PR/SHA mapping, review round counts, defects, claimed-vs-observed summaries, and deterministic 40/25/20/10/5 weighted rubric scores for `CINE-001`..`CINE-028` plus split follow-ups (`#52`, `#63`, `#81`, `#101`) | Harvested directly from live GitHub API (`pulls`, `issues`, `reviews`, `comments`), `git log --first-parent origin/main`, and Notion `CineMatch · Execution Tasks` + Learning Log |
| [`clean-checkout-verification.json`](./clean-checkout-verification.json) | Exact command matrix, exit codes, durations, test counts, source-inventory delta (`a7b93e9b` → `a5211dd6`), `npm audit` prod vs dev breakdown, and 3 independent negative-case reproductions | Executed in a disposable detached clone (`%TEMP%\cine029-clean-replay-a5211dd6`, removed after capture) on Windows 11, Node `v24.22.3`, npm `11.11.1`, disposable PostgreSQL 18 |
| [`../../benchmarks/cine-029/benchmark-verdict-report.md`](../../benchmarks/cine-029/benchmark-verdict-report.md) | Full human-readable CINE-029 independent benchmark & evidence verdict report | Rendered consistently with both JSON artifacts above |

## Governance & Independence Notice

- CINE-029 explicitly requires an **independent reviewer separate from the implementer**, **no self-certified PASS**, **no invented speed/cost/performance stats**, and an **owner/designated-reviewer merge gate**.
- All prompts, tool-call counts, token costs, and wall-clock generation speeds that were not durably archived in GitHub/Notion are explicitly recorded as `NOT RECORDED`.
- Conflict-of-interest disclosure: the author model family (Gemini 4 Neon) implemented `CINE-027` (session `20ea9bbc`) and performed the read-only review-note audit / owner-commanded merge on `CINE-026`. Those rows rely strictly on independent reviewer records and clean-checkout verification and should be spot-checked by the independent CINE-029 reviewer.
