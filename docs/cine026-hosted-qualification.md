# CineMatch Ubuntu staging qualification

The qualification workflow runs the reviewed integration candidate on GitHub-hosted Ubuntu 24.04. The current candidate is PR #66 at `3690ba9575ea8f39680a0533c38c004722dda621`, which adds the GH-84 Next.js shutdown repair (PR #86, test and CI files only), the publisher connection diagnostics (PR #96, diagnostics only) and the Gate B step 8 warm-up and timing diagnostics (PR #98, test script only) and the publisher single immediate retry after a timed-out or reset request (PR #102, `supabasePublisher.ts` and diagnostics) to the initial candidate `00555c03d4173ac54750677207b78252e2063257`. The bootstrap PR targets `main` and leaves PR #66 unchanged. GitHub requires the workflow file on the default branch before it accepts `workflow_dispatch`. Merge the infrastructure PR through the normal owner review process. [GitHub dispatch rules](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch).

## Configure the staging environment

Open **Cinemania → Settings → Environments → cine026-staging**. Deployment branches and tags must use **Selected branches and tags** with the single branch rule `main` and no tag rules. Leave administrator bypass disabled. Store the inputs in **Environment secrets** or **Environment variables** as shown below.

Use only existing approved values from the CineMatch staging project `dmrbticnsczhyaiftrar`. Never put them in an issue, chat, repository-wide secret, commit, workflow input, or artifact. The project URL, database `postgres` and session port `5432` are fixed by the harness. Do not use the transaction pooler on port 6543. [Supabase database connection modes](https://supabase.com/docs/guides/database/connecting-to-postgres).

| Name | Scope | Purpose and source |
| --- | --- | --- |
| `SUPABASE_PUBLISHABLE_KEY` | Environment variable | Browser Realtime client and preflight HTTPS probe. Use the existing publishable key from **Supabase → CineMatch → Settings → API Keys** or the approved staging file. |
| `SUPABASE_PG_HOST` | Environment variable | IPv4 staging session pooler host from **Supabase → CineMatch → Connect → Session pooler**. Copy the hostname only. |
| `SUPABASE_PG_USER` | Environment variable | Existing approved staging database role from the same Session pooler dialog or approved file. Use the qualified username with the project suffix. |
| `CINE026_SESSION_POOL_SIZE` | Environment variable | Verified capacity for the staging session pool. Read the pool size under **Supabase → CineMatch → Database → Settings → Connection pooling**. The most demanding existing harness stage budgets up to 10 sessions. Set a verified numeric capacity of at least 10 only when the configured pool supports it. |
| `SUPABASE_PG_PASSWORD` | Environment secret | Existing password for the approved staging database role. Get it from the approved local credential store or the role custodian. The Connect dialog gives endpoint metadata and may show a password placeholder. |
| `SUPABASE_SECRET_KEY` | Environment secret | Existing server-only staging credential used for private broadcasts. Use the approved secret key under **Settings → API Keys** or the approved staging file. It is elevated and must stay server-side. |
| `SUPABASE_JWT_SECRET` | Environment secret | Existing staging JWT signing secret used by the pinned private-channel implementation. Retrieve it from the approved staging file or **Settings → JWT Keys → Legacy JWT Secret** if available to your account. Public keys and legacy role tokens cannot substitute for the signing secret. |

The approved database role must support the pinned fixture creation, readback, and run-owned cleanup operations. No cloud management access token, deployment token, production credentials, or new credential is needed. Confirm the project's network policy already allows the GitHub-hosted runner to reach the session pooler and HTTPS origin. If it requires static IPs, preserve that restriction and resolve the runner choice separately. [GitHub-hosted networking](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#ip-addresses) · [Supabase API keys](https://supabase.com/docs/guides/getting-started/api-keys) · [Realtime custom JWTs](https://supabase.com/docs/guides/realtime/postgres-changes#custom-tokens).

## Verify and execute

Once the owner confirms the setup and an exclusive staging window, the qualification agent verifies the environment policy and configured names with GitHub's API. To list variable names without reading values, use the API with a field filter.

```sh
gh api repos/KaisAbiyyi/cinemania/environments/cine026-staging/secrets --jq '.secrets[].name'
gh api repos/KaisAbiyyi/cinemania/environments/cine026-staging/variables --jq '.variables[].name'
```

The agent dispatches the workflow on `main`, first in `preflight` mode. This verifies the pinned candidate, guarded staging TLS/HTTPS, project scope, capacity and empty state without creating fixtures. When it passes and the exclusive window is still confirmed, the agent dispatches a fresh `full` invocation with the same candidate and project, and `exclusive=true`. If the qualified window ends, require fresh consent. Use a new dispatch after diagnosis instead of GitHub's Re-run button, which reuses the prior invocation.

`gate-a-only` mode runs only the five targeted browser cases, then Gate D cleanup and independent readback. Gates B and C stay `NOT RUN` even when Gate A passes. Its distinct success verdict is `WARM-PATH GATE A ONLY PASSED; COLD-PATH NOT QUALIFIED`, which is never complete A–D acceptance and never a cold-path result. Both workload modes begin with a bounded Realtime warm-up, described below. The `full` workflow (refused, `FULL_MODE_NOT_ADMITTED`) would run the five targeted cases, hosted worker proof and 39 browser cases in order; it is replaced by one-gate modes (`gate-b-only`, `gate-c-<browser>`) and the `aggregate` mode, described in the section on per-gate modes. Each workload invokes the existing PostgreSQL qualification lease and the supervisor's post-release read-only audit. Repository concurrency prevents overlapping Actions jobs. The exclusive window must also cover any local or other external staging users.

The job checks cleanup even when a workload exits unsuccessfully. A timeout, cancelled job or lost runner can prevent cleanup from being confirmed. In that case keep the HOLD and verify the designated project with a fresh guarded read-only session before any retry. Only run-owned fixtures may be removed through authorized cleanup.

Read the Actions job summary and the `cine026-staging-evidence-<run id>` artifact. The artifact contains fixed case labels, outcomes, sanitized first-failure diagnostics, counts and timings. Browser video, screenshots, raw traces, child logs and credential files stay outside the upload path. A WebSocket frame and a GET that begins after that frame are reported separately. The agent uses the verified run and artifact links to update PR #66, both issues and both Notion tasks. The Actions job uses a read-only repository token throughout.

## Cold-start probe (`cold-start-probe` mode)

A diagnostic, never acceptance. It tests whether the first broadcast after the Supabase Realtime tenant has shut down is slower than the application publisher's fixed 1500 ms deadline. It sends one connection warm-up (`GET /auth/v1/health`, Auth rather than Realtime, so the first probe reuses an established TCP/TLS connection) and then exactly ten private broadcast POSTs to synthetic random topics, with the same endpoint, headers and body shape as the application publisher:

| Probe | Role | Question |
| --- | --- | --- |
| P1 | `cold_first` | Does the first request after tenant idle exceed 1500 ms? |
| P2, P4 | `warm_same_room` | Is the same room fast once the tenant is warm? |
| P3, P5 | `warm_other_room` | Is a different room fast on the same warm tenant (per-tenant or per-room effect)? |
| P6 to P10 | `warm_concurrent` | Do five concurrent rooms (the Gate A client count) stay fast? Reported separately from the verdict. |

Bounds: a 10 s diagnostic deadline per request, a 75 s wall limit, no retries, no repeat when the tenant turns out to be warm. The application deadline, retry policy, database pool and acceptance gates are untouched. The probe never opens a PostgreSQL connection except the exclusive lease session, never creates application rows, and records a request as accepted only on an HTTP 202 response. A written body without a response is reported as no response. Provider acceptance is not subscriber delivery; delivery stays covered by the browser gates.

Cleanup is fail-closed: the lease release must be acknowledged and an independent fresh session must read back the empty baseline (one bounded 135 s quiet window for retained pooler sessions), otherwise Gate D is `UNCONFIRMED` and the verdict is `HOLD`. Gates A to C stay `NOT RUN`.

Verdict codes: `COLD_START_REPRODUCED` (P1 above 1500 ms, sequential warm probes below it), `COLD_START_PARTITION_MISSING` (P1 returned HTTP 422 matching `Missing messages partition` — a dedicated cold-path category tracked in GH-81, separate from `client_deadline` timeouts and generic `INCONCLUSIVE_FIRST_PROBE_FAILED`; raw body text is never copied into evidence), `PER_ROOM_EFFECT_OBSERVED`, `WARM_PATH_NOT_CLEAN`, `INCONCLUSIVE_NOT_COLD` (the first request was already fast: the tenant was warm), `INCONCLUSIVE_FIRST_PROBE_FAILED`. The verdict is a latency classification. Whether the tenant really started up during P1 is confirmed separately with the provider's `realtime_logs` (`Connection process starting up`, `CheckConnection`, `Starting stream replication`, `POST /api/broadcast ... Sent 202 in N ms`, or `UnprocessableEntity: Missing messages partition`). Before dispatching, confirm from those logs that the tenant has shut down (`Tenant ... has been terminated: :shutdown`) and has not started again. Dispatch once per exclusive window.

## Realtime warm-up and the two evidence classes (`gate-a-only` and `full`)

> `full` is currently refused by the consent step before any staging step (`FULL_MODE_NOT_ADMITTED`); see the last section. Statements below about `full` describe the verdict logic that remains in code, not an admitted mode.

The cold-start probe (above, run 45274114936) showed that the first private broadcast after the Supabase Realtime tenant has shut down took 2632 ms (2481 ms at the provider, with a 1335 ms `CheckConnection`), while later broadcasts to the same or other rooms took 377 to 428 ms. The application publisher's 1500 ms deadline is therefore shorter than a tenant start. Hosted gates are split into two evidence classes so that neither can be mistaken for the other.

### Warm-path acceptance (this workflow)

`gate-a-only` and `full` first run a **qualification-only Realtime warm-up**, labelled `Realtime warm-up (qualification-only)` in the job summary and `warmup` in the evidence artifact. It warms Realtime itself, not `GET /auth/v1/health` (a different service that does not start the tenant).

- Exactly three private-broadcast POSTs with the application's endpoint, headers and body shape, to synthetic random topics. No retries, no PostgreSQL access, no application rows, a 20 s wall limit.
- `W1` starts the tenant (10 s diagnostic deadline, must return HTTP 202). `W2` and `W3` go to two further synthetic rooms and must each return HTTP 202 within 1500 ms (the application deadline, used here only as a readiness bar).
- **Fail-closed.** A 401, 403, any other status, a timeout, a transport error or a slow verification is `NOT_READY`. The run then stops before Gate A with `WARMUP_NOT_READY`; gates stay `NOT RUN` and the verdict is `HOLD`.
- The warm-up holds the exclusive staging lease on its own session. It releases the lease with confirmation and an independent fresh session reads the empty baseline back (one bounded 135 s quiet window) **before** any workload starts. The workload then takes its own lease exactly as before. An unconfirmed release or readback stops the run (`WARMUP_CLEANUP_UNCONFIRMED`, Gate D `UNCONFIRMED`).
- `firstRequestOverAppDeadline` is a latency classification. Whether the tenant really started is confirmed separately in the provider's `realtime_logs`. The evidence also records `completedAt` and each workload's `startedAt`.
- Not changed: the application, its 1500 ms deadline, retry policy, database pool, the zero-transport-failure gate, credentials handling and the existing preflight. A transport failure during a gate still fails that gate.

Verdicts are labelled by what they prove:

| Mode | Success verdict | Meaning |
| --- | --- | --- |
| `gate-a-only` | `WARM-PATH GATE A ONLY PASSED; COLD-PATH NOT QUALIFIED` | Five targeted cases passed on a warmed tenant. Not A-D acceptance. |
| `full` | `WARM-PATH ACCEPTANCE: ALL GATES PASSED; COLD-PATH RECOVERY NOT QUALIFIED` | Gates A to D passed on a warmed tenant. |

The evidence also carries `coverage: { warmPathAcceptance, coldPathRecovery }`, where `coldPathRecovery` is always `NOT QUALIFIED` in these modes. A passing warm run never claims that the cold path passed.

Limitation: the warm-up is performed once, before Gate A. Hosted gates keep browser clients connected, which keeps the tenant running, and the earlier Gate A-only run took about 3.5 minutes from start to cleanup. Provider logs showed a tenant ending about 10 minutes after it started with no connected users. If the tenant went idle between gates, a later transport failure is still reported by the existing diagnostics and still fails the gate. It is never masked.

### Cold-path recovery (separate criterion; SLO adopted 2026-12-06 under GH-81)

> **Status update (2026-12-06):** Owner approved the formal Cold-Path Recovery SLO (`Option 1A + Option 2A`) and closed [Issue #81](https://github.com/KaisAbiyyi/cinemania/issues/81#issuecomment-7456237042) based on Phase A (`PR #115`) and Phase B (`n = 3` hosted `cold-start-probe` samples). See the dedicated **GH-81 Cold-Path Recovery SLO** section at the end of this document. Warm-path gate verdicts (`gate-a-only`, `gate-b-only`, `gate-c-*`) still keep `coldPathRecovery: "NOT QUALIFIED"` because those modes explicitly warm the tenant first.

Cold-path recovery asks what a user experiences when the first room event after tenant idle is published. It is a different question from warm-path correctness and is measured separately via `cold-start-probe` plus offline outbox retry tests. The original design criteria below remain the measurement baseline:

| Measure | Definition | Existing evidence source |
| --- | --- | --- |
| First-publish latency | Time of the first provider request after idle, split into client, provider (`Sent 202 in N ms`) and tenant start (`CheckConnection`). | Cold-start probe; transport diagnostics (`ms`, `category`, `phase`). |
| Bounded outbox recovery | Time from the first failed attempt to the outbox marking the event delivered, and the number of attempts. | `CINE026_TRANSPORT_DIAGNOSTICS` (`outbox`, `observedAfterFailureMs`, outcomes). |
| First-event delivery latency | Time from the event's durable receipt to the private WebSocket frame at a subscriber, and to a GET that started after that frame. | Browser convergence evidence (`hintAfterAnchorMs`, `snapshotStartAfterAnchorMs`, `renderedAfterAnchorMs`). |
| Ordering | Versions seen by every client are monotonic with no gap or duplicate, including the event that was retried. | Convergence evidence and version checks. |
| Resource impact | Connection-seconds held under the per-room advisory lock, peak advisory waiters, lock timeouts, peak sessions against the pooler budget. | Hosted metrics `counts` and `peaks`. |

Rules for using the measurements:

1. A cold-path run is repeated only as often as the exclusive window and the idle time between samples allow; every sample is reported with min, median and max, never a single pass or an average alone.
2. A cold-path SLO is proposed by the owner from the observed distribution and the product's tolerance for a delayed first event, then reviewed independently before adoption. Until then the criterion is `NOT QUALIFIED` and the measurements are informational.
3. If warm-path acceptance passes but the cold-path distribution is unacceptable, an application-side remediation is scoped as a separate task with before-and-after latency and pool profiles, including the connection-hold trade-off of any longer deadline inside the outbox lock.

## Anggaran supervisor dan preservasi bukti

Run 45281615554 mencatat WebKit mulai pukul 22:59:20.362 UTC. Pada 23:06:20.373 UTC, batas 420 detik menghentikan supervisor walaupun Playwright mencatat 3/3 lulus. Artefak tidak memuat fase terakhir, ringkasan transport, atau metrik cleanup WebKit. Waktu yang sama sebelumnya dipakai untuk build, eksekusi tes dan teardown. Bukti tersebut mengonfirmasi persaingan anggaran, sedangkan aktivitas teardown yang sedang berjalan saat cutoff tidak dapat ditentukan.

Supervisor Actions memakai adapter terhadap hook kandidat yang sudah dipin. Guard project, lease, cleanup fixture, dan audit read-only setelah pelepasan lease tetap dijalankan oleh supervisor kandidat. Batas publisher, konfigurasi pool, retry dan assertion Playwright tetap.

| Anggaran | Batas |
| --- | --- |
| Eksekusi | Gate A diturunkan dari batas kasus yang dideklarasikan spec kandidat (lihat bagian terakhir): Chromium dan Firefox 465 detik, WebKit 1245 detik. Gate B 19 menit tetap nominal. Gate C kini dijalankan per browser, dengan anggaran dari batas deklarasi 13 kasus (3105 detik); lihat bagian mode per gate. Build dan child workload memakai anggaran ini. |
| Teardown per workload | 240 detik sejak child selesai atau supervisor diminta berhenti. Cadangan ini mencakup quiet window 135 detik, penyelesaian child/monitor, pemeriksaan port, pelepasan lease, dan audit SQL dengan koneksi baru. |
| Eskalasi dan ceiling absolut | SIGTERM hanya dikirim ke supervisor untuk meminta teardown. Jika teardown melewati batas, grup proses mendapat SIGKILL paling lambat setelah 6 detik. Ceiling per workload adalah anggaran eksekusi yang tersedia + 240 detik + 6 detik. |
| Job kualifikasi | Tetap 120 menit. Jam dimulai dari langkah pertama job kualifikasi. Sebelum tiap workload, waktu untuk cleanup, eskalasi dan tiga menit untuk penutupan/upload disisihkan. Workload berikutnya tidak dimulai jika sisa waktu tidak cukup. Sebelum membuka preflight untuk mode workload, runner juga mencadangkan 150 detik untuk preflight dan delapan menit untuk warm-up beserta readback. Sisa waktu dicek lagi sebelum warm-up. |

Anggaran eksekusi nominal A/B/C berjumlah 95 menit. Lima cadangan teardown dan eskalasi berjumlah 20 menit 30 detik. Menjumlahkan batas nominal dengan setup dan warm-up secara bersamaan bisa melampaui 120 menit. Anggaran eksekusi efektif setiap tahap karena itu dihitung ulang dari waktu job yang tersisa. Kekurangan waktu atau timeout yang benar-benar terjadi menghasilkan HOLD. Skenario, assertion serta ambang transport dan status tetap utuh.

Artefak diperbarui secara atomik saat fase berubah, saat ringkasan transport parsial tersedia, dan saat hasil akhir diterima. Status `partial` menandai checkpoint dengan verdict HOLD. Hasil akhir mencantumkan fase terakhir, timeout yang terjadi, dan bukti terminal yang hilang. Counter parsial dapat membantu diagnosis tetapi tidak mengesahkan Gate A–D. Ringkasan transport terminal yang kosong juga tidak membuktikan nol kegagalan. Respons non-2xx pada ringkasan terminal tetap menggagalkan gate, termasuk penolakan yang dicatat terpisah dari counter status supervisor. Kandidat sekarang menahan log proses app/worker turunan Gate B ketika sukses. Jika laporan transportnya kosong, recovery proof Gate B tidak cukup untuk PASS dan pengambilan bukti transport turunan perlu ditangani sebelum acceptance full. Cleanup memerlukan laporan supervisor yang lengkap, pelepasan lease terkonfirmasi dan readback nol dari sesi baru. Timeout saat eksekusi tetap menggagalkan gate meskipun cleanup berhasil. SIGKILL grup tidak mencakup program yang telah membuat grup terpisah, seperti server yang diluncurkan Playwright dalam keadaan detached. Jalur paksa tetap UNCONFIRMED dan membutuhkan audit read-only terpisah setelah job. Jika job dihentikan sebelum langkah upload berjalan, checkpoint lokal mungkin tidak tersedia sebagai artefak Actions.

[Run 45281615554](https://github.com/KaisAbiyyi/cinemania/actions/runs/45281615554) · [Review independen](https://github.com/KaisAbiyyi/cinemania/pull/66#pullrequestreview-6031016598).

## Anggaran turunan, progres terstruktur, dan bukti proses turunan (epoch 10)

Run [45328006067](https://github.com/KaisAbiyyi/cinemania/actions/runs/45328006067) (`gate-a-only` pada `main` `0c3cc6f`): preflight dan warm-up lulus, Chromium 1/1 dan Firefox 1/1 lulus dengan cleanup terverifikasi, WebKit mencapai `WORKLOAD_EXECUTION_TIMEOUT` pada batas eksekusi tanpa laporan Playwright. Transport WebKit sebelum timeout: 40 dari 40 HTTP 202, tanpa kegagalan. Bagian ini memisahkan penyebab yang dapat dibuktikan dari sumber, hipotesis yang belum terbukti, dan alat ukur yang ditambahkan agar dispatch berikutnya dapat membedakannya.

### Konflik anggaran 420 detik dan test 600 detik (diamati dari sumber)

Spec kandidat `00555c0` menetapkan 180 detik untuk setiap kasus (blok describe), 240 detik untuk kasus host-grace alami, dan `test.setTimeout(600000)` untuk kasus exhaustion dua puluh kartu. Tiga kasus WebKit pada Gate A (interupsi socket halaman yang sama, transport cut, exhaustion) berjalan serial dalam satu workload. Batas lama 7 menit per workload tidak dapat memuat batas deklarasi kasus itu (180 + 180 + 600 detik) ditambah startup. Test pembanding di `execution-budget.test.cjs` membaca spec yang dipin dan gagal jika repin mengubah batas yang disalin.

Anggaran baru dihitung, bukan sekadar dinaikkan: `startup + jumlah batas kasus terpilih + margin pelaporan`. Startup 255 detik = `webServer.timeout` 120 detik (konfigurasi staging) + kesiapan worker 15 detik (150 polling x 100 ms) + allowance `next build` 120 detik (supervisor kandidat tidak membatasinya; teramati 2 sampai 21 detik). Margin pelaporan 30 detik.

| Workload Gate A | Kasus (batas deklarasi) | Anggaran eksekusi |
| --- | --- | --- |
| Chromium | 1 x 180 detik | 465 detik |
| Firefox | 1 x 180 detik | 465 detik |
| WebKit | 180 + 180 + 600 detik | 1245 detik |

Anggaran tetap terbatas dan dipotong oleh ceiling job 120 menit lewat `planWorkload`. Pemotongan dicatat sebagai `budgetBinding` pada workload, sehingga timeout karena ceiling dapat dibedakan dari child yang macet. Sebelum staging disentuh, runner menolak Gate A jika jumlah ketiga anggaran, cleanup dan grace tidak muat dalam sisa job (`WORKFLOW_BUDGET_EXHAUSTED`). Worst case Gate A: 2175 detik eksekusi + 738 detik cleanup dan grace. Timeout per kasus tetap ditegakkan oleh Playwright. Tidak ada assertion, timeout kasus, atau ambang transport yang berubah.

**Keterbatasan `full` (kini diblokir fail-closed sebelum staging, lihat bagian mode `full`; mengangkatnya perlu keputusan owner dan review terpisah):** batas deklarasi tiga browser x 13 kasus berjumlah 2820 detik per browser, sekitar 146 menit dengan startup, lebih dari ceiling 120 menit. Anggaran nominal Gate B 19 menit dan Gate C 55 menit tidak dihitung ulang di PR ini. Gate C kemungkinan tidak muat dalam satu job pada laju yang teramati (perkiraan, belum diukur: exhaustion saja sekitar 7 menit per browser). Opsi yang perlu diputuskan terpisah: memecah `full` per browser, atau menaikkan ceiling job dengan alasan yang direview. Test `the full matrix cannot be guaranteed inside one 120 minute job` menjaga klaim ini.

### Progres terstruktur per kasus

Reporter `progress-reporter.cjs` (milik repositori workflow, dimuat dengan `--reporter=json,<path>`, kandidat tidak diubah) mencetak baris `CINE026_PROGRESS` yang hanya memuat indeks kasus pada seleksi, status enum, durasi, batas kasus, penghitung langkah per kategori, jumlah POST API, serta durasi `Before Hooks` dan `After Hooks`. Judul kasus, judul langkah, URL, locator, pesan error, attachment, dan payload tidak pernah dicetak (test memakai judul dan URL kanari, termasuk dengan Playwright asli). `printsToStdio()` bernilai true agar Playwright tidak menambah reporter dot yang menempelkan karakter di depan baris. Akibatnya reporter dot juga tidak lagi mencetak output `webServer` (server aplikasi) dan output kasus, padahal di situlah server aplikasi menulis baris `[CINEMATCH_REALTIME_*]` (celah bukti T1, run 45775582526). Karena itu reporter ini meneruskan output stdout/stderr `webServer` dan kasus ke stderr prosesnya sendiri, baris demi baris (potongan pipe yang terbelah disambung kembali), agar supervisor dapat menghitungnya. Teks yang diteruskan tidak diparse atau disimpan oleh reporter, dan hanya dibaca supervisor melalui allowlist-nya.

Adapter supervisor menambah `CINE026_DB_SAMPLE` dari hasil `readState` milik monitor kandidat setiap 3 detik: jumlah votes, events, pending, rooms, participants, advisory waiters, idle transactions, usia pending tertua, dan waktu round trip pembacaan itu. Tidak ada sesi atau statement baru; wrapper pasif. Progres exhaustion 20 putaran diturunkan dari kenaikan jumlah votes (dua permintaan vote per putaran, 40 vote untuk 20 putaran), bukan dari judul langkah. Ini turunan, bukan pengukuran langsung per putaran.

Ledger `workload-progress.cjs` membangun ulang semuanya dari enumerasi dan integer terbatas. Waktu memakai jam kedatangan supervisor, bukan stempel dari anak. Seri sampel dibatasi 40 titik (puncak disimpan terpisah), kasus 24, stream proses turunan 16. Saat timeout, progres diklasifikasi `CASE_ACTIVE_PROGRESSING` atau `CASE_ACTIVE_STALLED` (ambang 150 detik: tunggu diam terpanjang yang dideklarasikan, 100 detik, ditambah 50%), `BETWEEN_CASES_*`, `RUN_ENDED`, atau `NO_PROGRESS_EVIDENCE`. Klasifikasi hanya atribusi; timeout tetap HOLD.

Jika Playwright sudah melaporkan `run_end` tetapi supervisor kandidat tidak masuk fase `teardown` dalam 120 detik, workload dihentikan sebagai `PLAYWRIGHT_TEARDOWN_STALLED` (HOLD) alih-alih menunggu sisa anggaran eksekusi. Pemeriksaan ini membedakan teardown yang macet dari kasus yang lambat. Quiet window 135 detik berada sesudah fase `teardown` dan tidak memicunya.

### Celah diagnostik proses turunan Gate B

`two-instance-qualification.cjs` kandidat menyimpan hanya ekor kecil output proses Next, worker dan committer turunan dan mencetaknya saat gagal, sehingga nol kegagalan transport tidak dapat dibedakan dari bukti yang hilang. `nested-stream-tap.cjs` dimuat dengan `--require` hanya pada proses Gate B, membungkus `child_process.spawn`, dan untuk setiap proses turunan app, worker dan fault mencatat nomor generasi, apakah stream output terpasang (`piped`), jumlah baris yang diteruskan dan dibuang, serta cara berakhir. Proses lain (misalnya browser yang diluncurkan Playwright) tidak dipasangi dan tidak dilaporkan. Preload dilepas dari `NODE_OPTIONS` proses turunan.

**Sanitasi di sumber.** Baris mentah tidak pernah diteruskan. `nested-stream-lines.cjs` membangun ulang baris kanonik dari field yang diizinkan (`r` delapan heksadesimal, `v`, `ms`, `kind`, `status`, `category`, `code`, `phase`, `startedAt`, `attempt`, `outcome`, dengan pola nilai ketat) atau mengembalikan null. Teks bebas, host, identifier, dan field tambahan dibuang sebelum baris meninggalkan proses turunan (test memakai kanari rahasia pada setiap tag). Parser diagnostik kandidat dan counter supervisor tetap membaca baris kanonik yang sama, sehingga hitungan `providerTransport`, `providerStatus`, `capacity`, `lockTimeout` dan reset ikut mencakup proses turunan. Batasnya: sanitasi ini menjamin isi baris yang diteruskan, bukan bahwa proses turunan tidak menulis hal lain ke pipenya sendiri (itu tetap di dalam proses Gate B dan tidak dipublikasikan).

**Kelengkapan.** Gate B hanya dapat PASS jika `nestedProblems` kosong. Rencana generasi adalah tepat, bukan minimum, dan diturunkan dari titik panggilan pada jalur sukses sumber yang dipin: 3 app (dua instance awal dan instance pertama setelah committer dibunuh), 5 worker (dua awal, dua setelah restart pertama, satu setelah restart kedua), dan 2 committer fault. Test menghitung titik panggilan itu pada sumber yang dipin sehingga repin yang mengubahnya gagal. Setiap generasi harus:

- punya catatan spawn berurutan tanpa lompatan nomor, dan stream app dan worker terpasang (committer fault berjalan dengan stdio diabaikan oleh desain dan tidak diwajibkan);
- punya catatan terminal `exit`. Spawn tanpa exit, atau diam, tidak pernah dianggap bersih;
- tidak berakhir dengan crash tak terduga (kode non-nol tanpa sinyal). Pembunuhan yang disengaja (restart, cleanup) sah;
- tidak perlu menghasilkan lalu lintas HTTP, karena generasi yang sengaja idle tetap sah.

Catatan duplikat, tidak berurutan, tanpa spawn (orphan), malformed, atau melebihi tabel (16 stream) dihitung sebagai `invalid` dan menolak Gate B. Terakhir, untuk setiap generasi jumlah baris kanonik yang diterima pembaca luar harus tepat sama dengan jumlah yang dilaporkan diteruskan. Kelebihan pada satu generasi tidak menutupi kehilangan pada generasi lain. `exit` membawa tally pada saat itu karena `close` dapat tertunda jika turunan memegang pipe. Evidence Gate B memuat `nestedProblems` sebagai daftar enumerasi.

### Lokasi kegagalan Gate B dan klasifikasi proses `fault` (GH-84, dua run Gate B yang gagal)

Dua dispatch `gate-b-only` pada `main` `849add2` (run 47045195355 dan 47047056545) gagal dengan pola yang sama: workload exit 1 sekitar 7 menit setelah mulai, `nestedProblems: ["fault_generations"]`, dan `missingEvidence: ["nested_streams"]`. Dua perubahan menjawab celah bukti itu. Keduanya tidak mengubah ambang penerimaan: `EXPECTED_NESTED` tetap `{ app: 3, worker: 5, fault: 2 }`.

**Klasifikasi `fault` dipersempit.** Artefak kedua run mencatat tiga generasi `fault`, bukan dua. Generasi pertama berstdio terpasang, keluar dengan kode 0 dan mencetak 27 baris stderr, di antara worker 2 dan worker 3. Itu cocok dengan Chromium yang dibuka Playwright untuk tes tab nyata, yang baru bisa jalan setelah Chromium terpasang di job staging. `kindOf` memakai `/fault/i`, yang juga cocok dengan "de**fault**" pada argumen Chromium seperti `--disable-default-apps`. Kini hanya nama berkas helper yang tepat (`cine018-commit-fault.ts`) yang dihitung sebagai `fault`; proses lain menjadi `other` dan diabaikan tap. Pembuktian generasi pertama adalah Chromium diturunkan dari bentuk bukti dan pembacaan kode. Argumen Chromium tidak diamati langsung di run.

**Lokasi kegagalan script.** Script Gate B mencetak `Two-instance qualification failed:` diikuti stack saat gagal, tetapi adapter membuang semua output yang bukan event berskema. Adapter kini membaca baris itu dan mengirim satu event `CINE026_NESTED {"ev":"failure_site",...}`. Isinya hanya kelas error dari daftar tetap, token kode error, dan sampai tiga frame yang dikurangi menjadi nama berkas repositori dan nomor baris, dengan frame yang dikeluarkan hanya dari `candidate/tests/` dan `candidate/scripts/`. Pesan error, path, dan frame dependensi tidak pernah disalin. Peristiwa itu disimpan sekali di `progress.nested.failureSite` dan dicetak pada ringkasan job (`failure site AssertionError [ERR_ASSERTION] at two-instance-qualification.cjs:802`). Nomor baris dipetakan ke sumber kandidat yang dipin. Lokasi ini tidak mengubah apakah generasi dianggap lengkap, dan tidak menjadikan Gate B lulus.

**Batas.** Lokasi hanya tersedia jika script mencetak header kegagalannya. Kegagalan yang mematikan proses tanpa header (misalnya OOM kill) tidak menghasilkan lokasi. Nomor baris hanya bermakna untuk SHA kandidat yang dipin. Pembaca hanya mengambil stack milik error itu sendiri: frame dari `[cause]` atau `[errors]` yang menyusul tidak dipakai, sehingga error agregat yang semua frame-nya `node:` (misalnya `AggregateError [ECONNREFUSED]`) menghasilkan lokasi tanpa frame. Path yang memuat spasi atau tanda kurung tidak dikenali (frame-nya dibuang tanpa pesan); runner GitHub tidak memilikinya, jadi ini hanya berlaku untuk eksekusi lokal. Nama berkas bukan allowlist nama tetap: ia harus lolos pola token (maksimal 64 karakter `[A-Za-z0-9_.-]` dengan ekstensi `cjs`/`mjs`/`js`/`ts`) dan berada di `candidate/tests/` atau `candidate/scripts/` tanpa melewati `node_modules`. Akhiran query loader seperti `?tsx-namespace=1` dibuang, tetapi format keluaran `tsx` yang sebenarnya belum diverifikasi. Perubahan di `scripts/cine026-actions/` mengubah SHA workflow, jadi run Gate A, B, dan C harus diulang pada SHA baru sebelum agregasi.

**Versi WS pada kegagalan menunggu hint (run 47061214119).** Gate B pada `main` `1109087` gagal di `two-instance-qualification.cjs:357`, yaitu `reject(new Error("Timed out waiting for WS version …"))` di `waitForVersion`. Stack hanya memuat satu frame kandidat (callback timer), sehingga langkah pemanggilnya (7 atau 8, batas 12 detik atau 5 detik) tidak terbaca. Pesan itu memuat versi yang ditunggu dan daftar versi yang sudah diterima. Pembaca lokasi kini menyimpan hanya tiga integer dari kalimat itu: `want` (versi yang ditunggu), `seenCount` (jumlah hint ber-versi yang diterima) dan `seenMax` (versi tertinggi, atau `null` bila belum ada). Kata-kata pesan tidak disalin; bentuk yang tidak cocok persis (lebih dari tujuh digit, karakter selain angka dan koma, atau kalimat di luar baris header) menghasilkan `null`. Baris ringkasan menjadi, misalnya, `Error at two-instance-qualification.cjs:357; waiting for WS version 9, received 3 (highest 8)`. Ini tidak mengubah ambang penerimaan dan tidak membuktikan penyebab; versi itu hanya mempersempit di langkah mana hint tidak datang.

### Relay adapter ke pembaca luar (epoch 11)

Baris anak workload hanya terlihat oleh adapter (`runSupervisor`). Sebelum epoch 11 adapter tidak meneruskan `CINE026_PROGRESS` dan `CINE026_NESTED`, sehingga ledger, watchdog `run_end` dan akuntansi Gate B tidak dapat bekerja pada jalur hosted ([review R2](https://github.com/KaisAbiyyi/cinemania/pull/75#pullrequestreview-6035810251)). `event-relay.cjs` kini menjadi satu-satunya jalan:

- Event diterima hanya bila field-nya tepat sama dengan skema (tanpa field tambahan) dan setiap nilai berupa enumerasi, boolean, atau integer terbatas. Baris yang dikirim dicetak ulang dari nilai tervalidasi.
- Baris yang menyebut prefix tetapi tidak valid (termasuk terpotong, tertempel teks lain, terlalu panjang, atau berasal dari anak yang salah) menjadi penanda tetap `{"ev":"rejected"}`, paling banyak 64 per workload. Teks aslinya tidak ikut. Pembaca luar menghitungnya sebagai penolakan.
- `CINE026_PROGRESS` hanya dari proses Playwright, `CINE026_NESTED` hanya dari proses Gate B. Build dan worker mandiri tidak boleh mengirim keduanya.
- Tap memberi asal pada setiap baris kanonik (`CINE026_STREAM <kind> <generasi>`). Adapter memeriksa bahwa teksnya kanonik, lalu hanya meneruskan asalnya (`ev: diagnostic`). Counter kandidat dan parser transport tetap membaca baris itu di dalam adapter.

**Gate A** kini juga memerlukan `progressProblems` kosong: reporter terlihat, tanpa event reporter yang ditolak, jumlah seleksi cocok, setiap indeks mulai dan selesai tepat satu kali dengan `passed`, dan `run_end` `passed`. Ini syarat tambahan yang fail-closed. Laporan Playwright, metrik terminal, transport, dan cleanup tetap wajib seperti sebelumnya.

**Kelengkapan transport (semua gate)** memerlukan `transportProblems` kosong. Sampel DB monitor kini memuat `poison` dan `retries` (jumlah `retry_count`), dan ledger menjumlahkan setiap kenaikan dua hitungan berikut:
- `events − pending − poison`: batas bawah event yang terkirim.
- `retries`: batas bawah kegagalan publish yang dicatat outbox.

Hitungan dimulai dari nol. Itu hanya benar karena supervisor kandidat menolak mulai jika database tidak kosong (`assertEmptyHostedApplication` dan `assertClean` sebelum workload). Setelah itu penurunan karena cleanup fixture tidak dikurangkan, jadi dengan syarat awal kosong itu kedua angka tidak pernah dilebihkan. Keduanya juga bisa kurang, karena sampel diambil setiap 3 detik. Contohnya: event terkirim lalu terhapus di antara dua sampel, atau baris yang dibuat, gagal dipublish, lalu dihapus cleanup fixture sebelum sampel berikutnya. Kegagalan seperti itu tidak terlihat di sisi DB. Jadi cek ini menangkap kehilangan diagnostik yang sistematis (seperti T1), bukan setiap baris yang hilang. Penerbit tak teramati yang hanya gagal pada baris berumur pendek masih bisa lolos.

Kode masalah:
- `marked_below_dispatched`, `http_ok_below_dispatched`: outcome `marked` atau jumlah HTTP 2xx dari diagnostik lebih kecil dari batas bawah event terkirim. Artinya ada penerbit yang outputnya tidak teramati, sehingga syarat nol kegagalan transport tidak bermakna.
- `failures_below_db_retries`: jumlah `retry_scheduled` + `permanent_rejection` lebih kecil dari batas bawah `retries`. Artinya ada kegagalan yang tercatat di DB tetapi tidak terlihat. Percobaan `deferred` tidak mengirim request dan tidak menulis ke DB, jadi tidak dihitung di kedua sisi.
- `db_samples_missing`, `transport_missing`: tidak ada sampel DB atau laporan transport, dan workload juga tidak lulus.

Monitor kandidat membaca keadaan DB setiap 3 detik untuk Gate A, B dan C, jadi sampel tersedia di semua gate. Ringkasan job mencetak `dispatched in db >= N, marked M, http 2xx K; failures recorded in db >= R, observed F`.

Batas: relay tidak dapat membedakan reporter dari kode lain di proses Playwright yang sama yang sengaja mencetak event valid. `exit` juga bukan EOF, sehingga penguatan Gate B (EOF per stream, bukti pembunuhan yang disengaja) tetap pekerjaan terpisah dan mode `full` tetap ditolak.

### Mode `full` tidak diadmisi; acceptance A–D lewat mode per gate dan agregasi

Keputusan owner (2026-11-28): `full` dipecah per browser, dan cold-path dipisahkan dari CINE-026 ke #81.

`authorize` tetap menolak `DISPATCH_MODE=full` dengan `FULL_MODE_NOT_ADMITTED`, karena semua gate dalam satu job melampaui ceiling 120 menit. Penolakan terjadi di job `verify` (tanpa kredensial dan environment staging) sebelum langkah staging mana pun.

Penggantinya adalah lima dispatch satu gate. Masing-masing punya warm-up, lease, cleanup dan Gate D sendiri:

| Mode | Isi | Anggaran dari batas deklarasi | Verdict sukses |
| --- | --- | --- | --- |
| `gate-a-only` | 5 kasus Gate A | Chromium/Firefox 465 s, WebKit 1245 s | `WARM-PATH GATE A ONLY PASSED; COLD-PATH NOT QUALIFIED` |
| `gate-b-only` | bukti worker Gate B | 19 menit nominal | `WARM-PATH GATE B ONLY PASSED; …` |
| `gate-c-chromium`, `gate-c-firefox`, `gate-c-webkit` | 13 kasus satu browser | 3105 s (11 × 180 s + 240 s + 600 s + startup + margin), sekitar 52 menit | `WARM-PATH GATE C <BROWSER> ONLY PASSED; …` |

Gate C per browser kini **terikat sumber**: daftar 13 judul dikirim ke reporter progres, sehingga Gate C memerlukan `progressProblems` kosong seperti Gate A (sebelumnya kasus berindeks −1). Laporan Playwright tetap harus memuat tepat 13 kasus browser itu, semuanya `passed`.

**Admission Gate B.** Draft ini membuka `gate-b-only` melalui validator pada branch draft. Pada baseline `main`, mode tersebut masih ditolak (`GATE_B_NOT_ADMITTED`). Draft ini tidak mengotorisasi merge atau dispatch. Prasyarat Chromium sudah masuk `main` dan [smoke Linux tanpa staging lulus](https://github.com/KaisAbiyyi/cinemania/actions/runs/46127082321/job/140923952032). Pembukaan di `main` menunggu verifikasi dan review independen pada HEAD gabungan, persetujuan merge untuk SHA yang direview, dan konfirmasi jendela staging eksklusif. Mode `full` tetap ditolak.

Admission sebelumnya ditarik setelah probe menemukan proses server yatim di Linux. Tap tetap mencatat dua bagian bukti:
- **`kill`**: dicatat saat induk meminta penghentian lewat `child.kill()` milik proses itu. Ini satu-satunya cara kandidat menghentikan proses turunan (`stopChild`). Exit karena sinyal tanpa permintaan yang tercatat sebelumnya ditolak sebagai `<kind>_killed_unexpectedly`.
- **`eof`**: akhir tiap stream output (`out`, `err`) beserta tally finalnya. Generasi yang terpasang wajib mencapai akhir kedua stream, kalau tidak ditolak sebagai `<kind>_stream_not_drained`. Rekonsiliasi baris memakai tally EOF, bukan tally saat `exit`.

Rekaman `kill` sesudah `exit`, rekaman ganda, orphan, atau malformed dihitung `invalid`. Batas: `kill` hanya berarti `child.kill` dipanggil. Nilai baliknya dan kecocokan sinyal tidak diperiksa, sehingga ada jendela sempit (proses mati oleh OOM tepat sebelum `exit`) yang terlihat seperti permintaan.

**Mengapa admission ditarik.** Gate B menjalankan app sebagai `next dev`, yang mem-fork server sebenarnya dengan stdio diwarisi, lalu menghentikannya dengan `child.kill("SIGKILL")` pada induk saja. Di Linux, tes `real next dev stopped like Gate B stops it` gagal: kedua stream tidak berakhir dalam 20 detik setelah SIGKILL (run 46105227944, job `verify` 140856362023). Penyebabnya kini teramati, bukan lagi dugaan: pada run 46106450900 (commit `136fd2a`, job `verify`), setelah induk `next dev` di-SIGKILL, proses `next-server` hasil fork masih hidup di process group yang sama dengan induk PID 1 (di-reparent), kedua stream tidak berakhir, dan port tetap terbuka. Artinya `stopChild` milik kandidat lama (`00555c0`) meninggalkan server yatim di Linux. Akibatnya syarat EOF akan menolak Gate B yang sah dengan `app_stream_not_drained`, karena dua generasi app terakhir hanya diikuti beberapa query cleanup sebelum proses keluar (`two-instance-qualification.cjs:854-881` di kandidat). Di Windows server mati bersama induknya (EOF dalam beberapa ms), jadi hasil lokal tidak mewakili Linux. Server yatim itu juga berarti instance yang dianggap berhenti oleh Gate B tetap melayani di portnya sampai supervisor menghentikan seluruh process group di akhir.

Tes itu kini **mencatat pengamatan terpisah** (waktu sampai akhir tiap stream, status port, dan proses yang masih hidup di process group pada POSIX) sebagai baris `CINE026_NEXT_DEV_OBSERVATION` di log job `verify`. Pengamatan baru menjadi asersi ketika `GATE_B_ADMITTED` bernilai true: stream harus berakhir dalam 3 detik, port tertutup, dan tap melihat EOF kedua stream. Jadi admission tidak bisa diberikan selama bukti di Linux belum bersih. Menghilangkan syarat EOF demi mengakali ini tidak dipilih, karena itu melonggarkan bukti.

**Perbaikan kandidat (GH-84) dan cara probe melihatnya.** Perbaikan dikerjakan di kandidat sebagai issue terpisah ([#84](https://github.com/KaisAbiyyi/cinemania/issues/84), [PR #86](https://github.com/KaisAbiyyi/cinemania/pull/86), merge `45abb39`): server hasil fork memuat preload `next-dev-parent-guard.cjs` dan mematikan dirinya sendiri saat saluran IPC ke CLI putus. Hanya ada satu peluncuran yang membawa preload itu, yaitu `spawnNextInstance` di `tests/local-supabase/two-instance-qualification.cjs` milik kandidat. Karena itu probe tidak boleh menjalankan `next dev` buatannya sendiri: ia memanggil `spawnNextInstance` dan `stopChild` kandidat, jalur yang sama dengan Gate B, sehingga kandidat tanpa helper itu tidak bisa diamati sama sekali (di CI tes gagal). Helper tersebut memuat `pg` dan `@supabase/supabase-js` dari `scripts/local-supabase/node_modules`, jadi job `verify` dan, untuk `gate-b-only`/`full`, job `qualify` menjalankan `npm ci --prefix scripts/local-supabase` terkunci sebelum langkah yang memegang nilai staging.

**Chromium untuk Gate B.** Harness dua instance membuka Chromium melalui Playwright milik kandidat. Job `qualify` memasang Chromium dan dependensi sistem untuk `gate-b-only` dari direktori kandidat sebelum langkah yang menerima nilai staging. CI `pull_request` menjalankan perintah instalasi yang sama dengan cache browser khusus di direktori sementara runner, lalu membuka dan menutup Chromium headless. Log `CINE026_GATE_B_CHROMIUM_SMOKE_OK` mencatat versi browser yang berhasil dibuka. Smoke ini hanya memverifikasi prasyarat browser. Instalasi pada job `qualify` dan Gate B hosted menunggu dispatch yang diotorisasi.

Pada dua observasi awal, kedua stream berakhir sekitar 145 ms ([log pertama](https://github.com/KaisAbiyyi/cinemania/actions/runs/46116701667/job/140892044230), [log kedua](https://github.com/KaisAbiyyi/cinemania/actions/runs/46117405566/job/140894199036)). [Observasi akhir PR repin](https://github.com/KaisAbiyyi/cinemania/actions/runs/46119092005/job/140899412764) mencatat 197/196 ms. [Pembanding dengan peluncuran mentah dan pin yang sama](https://github.com/KaisAbiyyi/cinemania/actions/runs/46115536295/job/140888405058) masih menunjukkan server yatim.

**Lima observasi tambahan berturut-turut.** PR sampling sementara memakai HEAD `770a085ebfe49b27f179ab474bcb8e931581ae6f`. Checkout merge sintetis `d70d26c2c88a1961897ce8cb657a17389125abe5` memiliki tree identik `3405790514edd43cdfc321d8e92b8c4d9d7bdf07`. Kandidat tetap `45abb39b8706311dd791a8f09cd904498fb29287`. Kelimanya merupakan upaya terpisah dari satu workflow `pull_request` pada Ubuntu 24.04 image `20261122.23.1`. [Receipt sampling](https://github.com/KaisAbiyyi/cinemania/issues/84#issuecomment-7236454067)

| Upaya | Akhir stdout / stderr | EOF out / err | Port | processGroupAfter | Bukti |
| --- | --- | --- | --- | --- | --- |
| 1 | 165 / 164 ms | true / true | tertutup | `[]` | [Log 1](https://github.com/KaisAbiyyi/cinemania/actions/runs/46124238220/job/140915144728) |
| 2 | 157 / 156 ms | true / true | tertutup | `[]` | [Log 2](https://github.com/KaisAbiyyi/cinemania/actions/runs/46124238220/job/140915511301) |
| 3 | 118 / 118 ms | true / true | tertutup | `[]` | [Log 3](https://github.com/KaisAbiyyi/cinemania/actions/runs/46124238220/job/140915840752) |
| 4 | 96 / 95 ms | true / true | tertutup | `[]` | [Log 4](https://github.com/KaisAbiyyi/cinemania/actions/runs/46124238220/job/140916227461) |
| 5 | 141 / 141 ms | true / true | tertutup | `[]` | [Log 5](https://github.com/KaisAbiyyi/cinemania/actions/runs/46124238220/job/140916598727) |

Kelima job verifikasi menjalankan pemasangan paket tanpa staging. Instalasi paket di job `qualify`, Gate B hosted, serta agregasi lima run nyata masih **NOT RUN**. Observasi shutdown ini mencakup satu image runner dan belum mencakup alur Gate B hosted. Kelima upaya ini mendahului penggabungan [asersi nilai balik helper](https://github.com/KaisAbiyyi/cinemania/pull/90) dan [instalasi Chromium](https://github.com/KaisAbiyyi/cinemania/pull/93). CI draft pada HEAD gabungan memeriksa keduanya bersama.

**Mode `aggregate`** berjalan hanya di job `verify`, dengan token baca-saja (`actions: read`), tanpa environment atau kredensial staging. Mode ini menerima tepat lima ID run (`runs`), mengunduh artefak masing-masing, dan memeriksa (`aggregate.cjs`):
- tepat satu run per mode di atas, tanpa yang hilang, ganda atau asing;
- setiap run adalah `workflow_dispatch` workflow ini dari `main`, attempt 1, `completed`/`success`, dan artefaknya memuat `runId` run itu sendiri (artefak tidak bisa ditukar antar-run);
- SHA workflow sama di kelima run dan sama dengan `head_sha` run (run A tidak pernah menjadi bukti untuk SHA B), dan kandidat sama;
- setiap artefak `terminal`, verdict sukses mode-nya sendiri, preflight PASS, gate lain `NOT RUN`, Gate D PASS, warm-up READY dengan cleanup terkonfirmasi, tanpa `failure`, dan tanpa `missingEvidence` atau `transportProblems` di workload mana pun.

Agregasi tidak menilai ulang gate, karena setiap verdict sudah diputuskan harness pada SHA itu. Masalah dilaporkan sebagai enumerasi, dan hasilnya HOLD kecuali daftar masalahnya kosong. Verdict sukses: `WARM-PATH ACCEPTANCE: ALL GATES PASSED ACROSS FIVE RUNS; COLD-PATH RECOVERY NOT QUALIFIED`. Artefak `cine026-aggregate-evidence-<run>` disimpan 90 hari.

Karena artefak harus memuat `runId` dan SHA workflow harus sama, run lama (misalnya Gate A run 46040359400 pada `e264b97`) tidak bisa diagregasi. Kelima run harus dijalankan ulang pada SHA workflow yang sama setelah perubahan ini dan penguatan Gate B masuk `main`.

### Timing publikasi aplikasi pertama setelah W3

Adapter mengamati baris `[CINEMATCH_REALTIME_ATTEMPT]` pertama dari child workload mana pun dan memancarkan `CINE026_PUBLISH_FIRST` satu kali, hanya berisi enumerasi dan integer terbatas: `kind` (`http` atau `transport`), `via` (`worker` jika baris datang dari worker, `workload` jika dari proses Playwright dan server aplikasinya), `status`, dan `ms` durasi percobaan yang dilaporkan aplikasi sendiri. Supervisor luar mencap waktu kedatangannya dengan jam sendiri dan mencatat `observedAfterWorkloadStartMs` serta `observedAfterW3Ms` (dari akhir permintaan W3: `startedAt + ms` pada evidence warm-up). Label `basis: "supervisor_arrival"` berarti ini waktu observasi lokal. Ini batas atas waktu percobaan itu selesai, bukan waktu jaringan atau provider; durasi percobaan datang dari `attemptMs`. Jika W3 tidak diketahui atau nilai negatif, `observedAfterW3Ms` bernilai null, bukan angka palsu. Percobaan pertama bisa berasal dari worker, bukan jalur cepat aplikasi; `via` menunjukkan mana yang teramati. Ini tidak membuktikan publikasi pertama kasus mana pun, hanya yang pertama yang terlihat pada workload itu.

### Batas atribusi dan asumsi kebijakan

- Selisih jumlah votes adalah agregat seluruh staging yang teramati oleh monitor, bukan bukti penyelesaian putaran per room; selama satu room aktif per waktu, ia sekadar konsisten dengan progres putaran.
- `continuousPendingMs` adalah kehadiran baris pending yang terambil sampel setiap 3 detik. Ia dapat menggabungkan event berbeda dan bukan latensi satu event.
- Ambang diam 150 detik dan batas 120 detik setelah `run_end` adalah asumsi kebijakan saya (tunggu diam terpanjang yang dideklarasikan 100 detik ditambah 50%, dan jeda teardown), bukan ambang yang diukur. Timeout tetap HOLD; klasifikasi hanya atribusi dan dibedakan dari timeout yang sebenarnya.
- Progres yang dibawa reporter adalah penghitung dan durasi, bukan bukti penyelesaian putaran individual.

### Investigasi 64 lock timeout dan pending 10,28 detik (hipotesis, bukan kesimpulan)

Observasi dari artefak dan log provider run 45328006067 (dibaca agen ini; sumber `postgres_logs`):

- Hitungan lock timeout aplikasi (Chromium 22, Firefox 7, WebKit 64, total 93) sepadan dengan 95 baris `canceling statement due to lock timeout` di `postgres_logs` pada jendela yang sama. Kategori ini berasal dari `SET LOCAL lock_timeout = '250ms'` pada `pg_advisory_xact_lock` per room di `postgresOutbox.ts`. Itu menandai kontensi antar-pengirim outbox untuk room yang sama (jalur cepat setelah commit pada dua permintaan vote bersamaan, dan worker yang polling tiap 1000 ms). Baris tetap pending untuk percobaan berikutnya; `retry_scheduled` dan `retries` tetap 0 dan tidak ada kegagalan provider.
- `postgres_logs` juga memuat belasan `process N acquired ShareLock on transaction ... after ~4.3 s` (4,0 sampai 4,4 detik, berulang) dan beberapa `after ~1,3 s`. Itu menandai satu transaksi menunggu transaksi lain selama sekitar 4,3 detik, pola yang konsisten dengan dua permintaan vote bersamaan yang saling menunggu `SELECT ... FOR UPDATE` pada baris room.

Hipotesis H1, pending 10,28 detik sebagian besar adalah artefak ukur. Dari sumber (`postgresRoomRepository.ts`, jalur vote): `recordVoteCoreWithClient` mengambil `nowIso = this.now().toISOString()` di awal operasi, sebelum `SELECT ... FOR UPDATE` pada baris room, lalu menyimpannya sebagai `created_at` event `VOTE_RECORDED` (bukan `DEFAULT NOW()` saat commit). Jalur room-created, join, reconnect dan host-transfer memakai pola yang sama. Maka `oldest_pending_ms = clock_timestamp() - min(created_at)` mencakup waktu menunggu lock baris, antre pool, dan round trip sebelum event terlihat. Dukungan tambahan: pola tunggu 4,3 detik dan nilai puncak serupa pada ketiga browser (7,3 / 9,3 / 10,3 detik). Belum terbukti: besar kontribusi setiap bagian, karena tidak ada pengukuran langsung dari commit ke dispatch dan jalur lain tidak dibaca semuanya.

Hipotesis H2, latensi per permintaan didominasi round trip database melalui pooler dari runner ke project staging: tiap transaksi vote memuat banyak statement sehingga lock baris dipegang beberapa detik. Dukungan: tunggu 4,3 detik berulang. Belum terbukti: round trip tidak diukur sebelum ini.

Alat ukur yang ditambahkan, tanpa sesi atau statement baru: (1) `continuousPendingMs`, lama pending terus-menerus yang diamati sejak sampel pertama dengan pending lebih dari nol (tidak bergantung pada `created_at`); (2) waktu round trip `readState` per sampel (`rttMs`) sebagai proksi latensi pooler; (3) kenaikan votes per kasus. Membandingkan `oldestPendingMs` dengan `continuousPendingMs` pada dispatch berikutnya menguji H1; `rttMs` menguji H2. Tidak diusulkan dispatch instrumentasi tersendiri: Gate A-only berikutnya sudah menghasilkan semuanya.

Reproduksi offline (tanpa staging): `workload-progress.test.cjs` memodelkan timeline tiga kasus WebKit dengan laju sekitar 21 detik per putaran exhaustion. Anggaran lama 420 detik menghentikan run saat kasus exhaustion masih `CASE_ACTIVE_PROGRESSING` pada kurang dari 44 vote, sedangkan anggaran turunan membiarkan timeline yang sama selesai. Model ini memvalidasi interaksi supervisor dan anggaran, bukan laju staging.

Residual terbuka: penyebab WebKit melampaui 420 detik pada run itu (kasus lambat versus teardown) belum terbukti; progres per kasus pada dispatch berikutnya akan menunjukkannya. Sebab-akibat hint ke GET dan cold-path recovery tetap terbuka. Perubahan ini tidak mengubah kandidat, pin, deadline 1500 ms, retry, DB pool, atau gate nol kegagalan transport.

### Aturan transport `recovered-transport-v1` (menggantikan nol attempt gagal; #101)

Keputusan owner di chat 2026-12-04, dilacak di [#101](https://github.com/KaisAbiyyi/cinemania/issues/101). Sebelumnya `stableWorkload` mewajibkan `transport.failures` kosong dan `providerTransport === 0`, yaitu tidak ada satu pun attempt publisher yang timeout. Aturan itu menguji ekor latensi provider, bukan apakah pengiriman pulih: satu timeout 1501 ms muncul pada Gate C chromium 3 dari 3 run di 45abb39, pada C firefox di c846995, dan dua kali untuk versi 16 pada Gate B di a223b31, dan menurut kode satu timeout menunda hint paling cepat sekitar 6,5 detik (cooldown 5 detik di publisher ditambah backoff outbox 1 detik); pada Gate B itu melewati tunggu 5 detik untuk versi 16.

Aturan baru, dievaluasi per workload oleh `recoveredTransport` di `qualification.cjs`:

- Setiap attempt transport yang gagal harus diikuti outcome `marked` untuk room dan versi yang sama paling lama **10 detik** (`maxRecoveryMs` 10000) setelah kegagalan diamati. Tanpa `marked` setelah kegagalan, workload gagal.
- Paling banyak **3** attempt gagal per workload (`maxFailures`). Nilai 10 detik dan 3 adalah angka usulan yang disetujui owner di chat; agen tidak menetapkannya sendiri.
- `providerTransport` yang dihitung supervisor harus sama dengan jumlah failure yang diamati agregator. `omittedFailures` harus 0.
- Tetap nol toleransi: respons HTTP bukan 2xx (`nonOkCount`, `providerStatus`), `capacity`, reset koneksi DB, cleanup, bukti progres dan bukti proses turunan.
- Evidence workload memuat `recoveredTransport` ({ count, maxRecoveryMs, rule }) dan ringkasan menyebut "recovered provider timeouts N". Teks verdict tidak diubah supaya agregasi tetap membaca verdict yang sama; timeout yang pulih tidak disembunyikan.
- Tidak berlaku mundur: hasil di 45abb39, c846995 dan a223b31 tidak dinilai ulang sebagai lulus, dan setiap run pada SHA kandidat baru dikualifikasi sendiri.
- Garis relay proses turunan kini juga meneruskan `conn`, `connAgeMs`, `sinceLastUseMs` dan `try` (enumerasi dan bilangan bulat saja). Sebelumnya field koneksi dibuang di Gate B sehingga sebagian besar attempt tercatat `unobserved`.

Aturan ini hanya bermakna bersama perubahan publisher di #101 (satu retry langsung untuk kegagalan transport, cooldown 5 detik baru setelah attempt kedua gagal). Tanpa itu, hint yang gagal baru dikirim ulang setelah cooldown 5 detik ditambah backoff outbox. Pada artefak C firefox 47142221659 entri failure tidak pernah memuat `marked` (dugaan, belum diverifikasi: room sudah dibersihkan sebelum retry), sehingga pemulihan tidak teramati dan aturan ini akan gagal. Perubahan ini tidak mengubah deadline 1500 ms per attempt, jadwal retry outbox, ukuran pool, atau cold-path (GH-81), yang tetap NOT QUALIFIED.

#### Bukti sebelum/sesudah (GH-101 AC5), hardening N2–N4, dan verifikasi fault-injection lokal

Tabel berikut merangkum perbandingan bukti historis dari artefak GitHub Actions sebelum `#102`/`#103` (18 workload pada 14 run di kandidat `45abb39`, `c846995`, `a223b31`; sumber audit [Issue #28 comment-7430479665](https://github.com/KaisAbiyyi/cinemania/issues/28#issuecomment-7430479665)) dibandingkan 5 run warm-path sesudah `#102`/`#103` pada kandidat `3690ba9` / workflow `0a25ea2` (7 workload; aggregate [47394921811](https://github.com/KaisAbiyyi/cinemania/actions/runs/47394921811)):

| Dimensi AC5 | Sebelum `#102`/`#103` (`45abb39` / `c846995` / `a223b31`, 18 workload / 14 run) | Sesudah `#102`/`#103` (`3690ba9` / `0a25ea2`, 7 workload / 5 run) | Status / Catatan Jujur |
| --- | --- | --- | --- |
| Ekor latensi attempt HTTP normal (`http.maxMs`, `over1000Ms`, `over1400Ms`) | `425–663 ms`; `over1000Ms = 0`, `over1400Ms = 0` | `411–625 ms` (A: `411/625/496`, B: `600`, C: `449/577` ms; `over1000Ms = 0`, `over1400Ms = 0`) | **PASS (tanpa regresi jalur normal)** |
| Kegagalan transport hosted (`providerTransport` / `client_deadline`) | 5 run gagal: `45abb39` C chromium 3/3 ([47075287132](https://github.com/KaisAbiyyi/cinemania/actions/runs/47075287132), [47080088484](https://github.com/KaisAbiyyi/cinemania/actions/runs/47080088484), [47096835150](https://github.com/KaisAbiyyi/cinemania/actions/runs/47096835150): 1× 1501–1502 ms), `c846995` C firefox ([47142221659](https://github.com/KaisAbiyyi/cinemania/actions/runs/47142221659): 1× 1501 ms, `conn=new`), `a223b31` Gate B ([47348268557](https://github.com/KaisAbiyyi/cinemania/actions/runs/47348268557): 2× 1501 ms pada v16) | **0** kegagalan transport pada seluruh 5 run (`47360531335`, `47358200576`, `47366621202`, `47369974737`, `47388971593`); `recoveredTransport.count = 0`, `secondTryOk = 0` | **Real stall TIDAK terjadi pada run hosted `3690ba9`** — jalur pemulihan tidak teruji oleh stall nyata di staging (`NOT VERIFIED` di staging) |
| Waktu pemulihan timeout (`observedAfterFailureMs` ke `marked`) | Artefak gagal hanya mencatat `retry_scheduled` (+0–180 ms) tanpa `marked` teramati di entri failure (Gate B v16 melewati batas tunggu 5 s) | `n/a` di staging (0 stall); pada uji fault-injection lokal (loopback real 1500 ms timeout & `ECONNRESET`), retry ke-2 langsung sukses dan `marked` teramati jauh di bawah batas `R = 10 000 ms` | **PASS secara offline (fault-injection lokal)**; **NOT VERIFIED di staging hosted** |
| Penahanan lock & pool (`capacity`, `peakOtherSess`, `peakAdvWait`, `lockTimeout`) | `capacity = 0`, `peakOtherSess = 4–7`, `peakAdvWait = 0–4`, `lockTimeout = 4–210` (`oldest_pending_ms` puncak 6,85–22,38 s bergantung RTT lintas-wilayah) | `capacity = 0`, `peakOtherSess = 5–7`, `peakAdvWait = 0–3`, `lockTimeout = 6–207` (`oldest_pending_ms` puncak 8,11–17,82 s; `continuousPendingMs` 0–6,27 s). Batas teoretis penahanan lock saat stall: maks 2 × 1500 ms sekali per jendela cooldown 5 s | **PASS jalur normal (tanpa regresi)**; perilaku lock/pool saat stall nyata di staging tetap `NOT VERIFIED` |

**Keterbatasan yang dinyatakan secara jujur:** Karena tidak ada satu pun real stall provider yang muncul pada kelima run hosted `3690ba9`, keberhasilan warm-path `3690ba9` **bukan** bukti bahwa stall provider hilang dan **tidak** menguji alur retry `#102` maupun aturan `recovered-transport-v1` (`#103`) di staging nyata. Verifikasi end-to-end alur `#102` + `#103` (termasuk sanitizer `nested-stream-lines.cjs` N2, perilaku resolusi 1 `marked` per `(room, version)` N3, dan pelaporan eksplisit `Recovered transport` di ringkasan/agregasi tanpa mengubah string verdict parser `aggregate.cjs` N4) dijalankan secara offline melalui uji fault-injection loopback pada `tests/unit/realtime-transport-diagnostics.test.ts` serta suite unit `scripts/cine026-actions/*.test.cjs`.

### SLO Cold-Path Recovery Resmi (GH-81 — Disetujui Owner 2026-12-06, Issue #81 CLOSED)

Berdasarkan verifikasi offline Fase A ([PR #115](https://github.com/KaisAbiyyi/cinemania/pull/115) — klasifikasi HTTP `422 Missing messages partition` & uji retry outbox hingga `HTTP 202` `marked`) serta sampling hosted Fase B pada `main` `ac3c7210` (`n = 3` sampel `cold-start-probe` berurutan dengan jeda idle >= 14 menit dan Gate D `PASS` 3/3: [47631962297](https://github.com/KaisAbiyyi/cinemania/actions/runs/47631962297), [47633500330](https://github.com/KaisAbiyyi/cinemania/actions/runs/47633500330), [47635025362](https://github.com/KaisAbiyyi/cinemania/actions/runs/47635025362); distribusi P1 `min 2667 / median 2760 / max 2844 ms`, warm median `369–379 ms`, concurrent max `496–534 ms`, HTTP `422`: `0/3`), Owner (**Kais Abiyyi**, 6 Desember 2026) menyetujui **Option 1A + Option 2A** dan menutup [Issue #81](https://github.com/KaisAbiyyi/cinemania/issues/81#issuecomment-7456237042) sebagai **Done**:

1. **Option 1A — Dual-Tier Warm vs. Cold-Path Recovery SLO (AC4 Utuh):**
   - **Warm-path SLO (tetap):** batas attempt publisher `1500 ms`, warm sequential median `<= 600 ms`, warm concurrent max `<= 1500 ms`.
   - **Cold-path Recovery SLO (event pertama setelah tenant idle > 10 menit):**
     - Diagnostik `cold-start-probe` P1 HTTP 202 `<= 5000 ms`.
     - Pengiriman durable outbox end-to-end tingkat aplikasi pasca-abort percobaan pertama (`1500 ms`) + retry: **100% terkirim (`marked`)**, **0 event hilang / 0 poison**, latensi end-to-end `<= 15 s` (p99) / `<= 10 s` (median), dan seluruh event hangat berikutnya kembali memenuhi warm-path SLO.
   - **AC4 tetap utuh:** tidak ada perubahan pada deadline `1500 ms`, cooldown `5 s`, jadwal retry outbox (`1 s * 2^n`), maupun ukuran pool DB.
2. **Option 2A — Kebijakan Akuntansi HTTP `422 Missing messages partition`:**
   - HTTP `422 Missing messages partition` pada percobaan pertama di tenant dingin **tidak** dihitung sebagai pelanggaran SLO **apabila dan hanya apabila** durable outbox berhasil mengulang dan menandai event terkirim (`HTTP 202`) dalam anggaran pemulihan cold-path (`<= 15 s`) tanpa kehilangan/poison event.
   - Kemunculan 422 wajib tetap dicatat secara eksplisit (`COLD_START_PARTITION_MISSING` / `partitionMissingCount`). **HTTP 422 berulang (`>= 2` percobaan berturut-turut) atau HTTP 422 pada tenant hangat langsung dihitung sebagai pelanggaran SLO.**
