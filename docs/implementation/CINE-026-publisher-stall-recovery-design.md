# CINE-026/063: rancangan pemulihan stall publisher (opsi A + C)

Status: **DRAFT untuk review owner. Tidak ada kode yang diubah dan tidak ada dispatch staging.** Dibuat 2026-12-04 oleh Claude Sonnet 5.5 (sesi Claude Code), atas permintaan owner ("Ya, siapkan rancangan A+C"). Semua angka ambang di bagian C adalah **usulan**; agen tidak boleh menyetujui ambang penerimaan sendiri (AGENTS.md bagian 7, butir 5), dan GH-81 butir 4 melarang perubahan deadline, retry atau pool tanpa keputusan owner dan bukti sebelum/sesudah.

## 1. Masalah, dengan klasifikasi bukti

**Diamati langsung (artefak run):**

| Run | Kandidat | Gate | Temuan |
|---|---|---|---|
| 47075287132, 47080088484, 47096835150 | 45abb39 | C chromium | satu `client_deadline` (1501-1502 ms, fase `request_written_awaiting_response`) per run, 3 dari 3 |
| 47142221659 | c846995 | C firefox | satu `client_deadline`, koneksi `new` umur 0 ms; 13/13 kasus lulus tetapi aturan nol-kegagalan gagal |
| 47348268557 | a223b31 | B | dua `client_deadline` untuk versi 16 (startedAt sama, `retry_scheduled` dua kali), hint v16 tidak tiba dalam 5 detik (`two-instance-qualification.cjs:382`) |

Lulus: C chromium x2 dan C webkit di c846995, C firefox dan C webkit di 45abb39, A di c846995. Dari 9 run Gate C yang ada, 5 lulus dan 4 gagal; sampel kecil dan tidak independen.

**Dari kode (dibaca, bukan dijalankan):**
- Deadline per request 1500 ms: `src/lib/server/realtime/supabasePublisher.ts:11`.
- Setelah timeout, reset atau 5xx, proses itu menolak semua publish 5 detik (`PublicationDeferredError`): `supabasePublisher.ts:9`, `:39`, `:46`. Perilaku ini dikunci tes `tests/unit/supabase-publisher.test.ts` ("defers further sends for 5s after provider outage").
- Outbox menunda retry head `1 s * 2^retry_count` (maks 60 s): `src/lib/server/realtime/postgresOutbox.ts:46-53`. Event dikirim berurutan, jadi versi berikutnya menunggu head. Worker polling tiap 1 detik (`worker.ts:11`).
- Akibatnya satu timeout 1,5 detik menunda hint paling cepat sekitar 1,5 + 5 detik. Itu cocok dengan v16 di Gate B (tunggu 5 detik habis), tetapi **inferensi, belum diverifikasi dengan log**.

**Tidak diketahui:** berapa lama request yang diputus di 1,5 detik sebenarnya akan selesai (ekor latensi provider); apakah dua timeout bersamaan di app dan worker adalah satu stall provider (dugaan) atau kebetulan; apakah koneksi baru atau basi berperan. 80% attempt memakai koneksi baru, jadi kegagalan di koneksi baru tidak membedakan hipotesis.

**Kendala aturan saat ini:** `stableWorkload` (`scripts/cine026-actions/qualification.cjs:547`) mewajibkan `transport.failures.length === 0` dan `providerTransport === 0`. Aturan itu menghitung **attempt** yang timeout, bukan publikasi yang tidak pulih. Perbaikan perilaku apa pun tetap meninggalkan attempt gagal di catatan, jadi tanpa perubahan aturan Gate B dan Gate C akan gagal pada setiap run yang mengalami stall.

Temuan sampingan: di artefak C firefox 47142221659 (gagal), entri failure hanya memuat `retry_scheduled` dan tidak pernah `marked`, sementara `marked` 131 sama dengan `http 2xx` 131. Itu menunjukkan hint yang gagal tidak pernah terkirim ulang sebelum workload selesai (dugaan: room dibersihkan sebelum retry jatuh tempo; belum diverifikasi), jadi pemulihan tidak teramati. Dengan A pemulihan terjadi dalam beberapa detik dan bisa diukur.

## 2. Bagian A: perubahan publisher (PR ke cabang kandidat PR #66)

**Perubahan (A1, minimal):**
1. Di `createSupabasePublisher`, jika attempt pertama gagal karena kegagalan transport (timeout, reset, koneksi tertutup; bukan respons HTTP), lakukan **satu** attempt kedua segera dalam pemanggilan yang sama, dengan deadline 1500 ms yang sama per attempt.
2. Cooldown 5 detik hanya diset jika attempt kedua juga gagal (dua kegagalan berturut-turut). Perlindungan terhadap outage nyata tetap ada.
3. Tidak berubah: deadline 1500 ms per attempt, cooldown 5 detik, jadwal retry outbox, ukuran pool, penanganan 401/403/413, penanganan 5xx (tetap satu request lalu cooldown), urutan event.
4. Diagnostik: record ATTEMPT mendapat field bilangan bulat `try` (1 atau 2). Aggregator dan allowlist harness menyesuaikan.

**Mengapa A1, bukan opsi lain:** retry langsung menutup dua dugaan sekaligus. Jika penyebabnya koneksi basi, attempt kedua memakai koneksi baru (membatalkan request yang sedang berjalan menghancurkan socket-nya; ini perlu dikonfirmasi lewat field `conn` pada attempt kedua). Jika penyebabnya ekor latensi sesaat, attempt kedua kemungkinan cepat. Jika stall provider lebih panjang dari 3 detik, perilakunya kembali seperti sekarang. Menaikkan deadline hanya menutup kasus ekor, dan tanpa data ekor itu tebakan.

**Perkiraan efek (belum diukur):** penundaan hint setelah stall turun dari sekitar 6,5 detik atau lebih menjadi sekitar 1,5 detik ditambah durasi attempt kedua (kira-kira 2 detik jika attempt kedua seperti publish normal, 300-500 ms).

**Risiko:**
- Lock outbox menahan satu koneksi pool DB selama panggilan provider; kode menyebut anggaran pool 2 koneksi (komentar di `supabasePublisher.ts:6-8`). Terburuknya penahanan naik dari 1,5 detik menjadi 3 detik, sekali per jendela cooldown per proses. Ini harus diukur sebelum dan sesudah (GH-81 butir 4).
- Hint ganda: request pertama mungkin sampai tetapi responsnya terlambat, sehingga attempt kedua mengirim duplikat. Klien sudah mengabaikan hint ganda dan tidak berurutan (diuji di Gate B: `outOfOrderDuplicateIgnored`, `realDuplicateStaleHintsDidNotRepeatMatch`).
- Jika stall di sisi provider memengaruhi semua koneksi, attempt kedua ikut gagal dan biayanya hanya tambahan 1,5 detik.

**Tes yang harus ditambah atau diubah (`tests/unit/supabase-publisher.test.ts` dan lainnya):**
1. Timeout lalu sukses: `publish` resolve, `send` dipanggil 2 kali, tidak ada cooldown.
2. Timeout dua kali: `publish` reject (bukan Deferred), cooldown diset, publish berikutnya `PublicationDeferredError`, `send` total 2.
3. 5xx: tetap satu request lalu cooldown (tidak berubah). Kasus `timeout` pada `it.each` yang ada diubah sesuai perilaku baru.
4. 401/403/413 tidak di-retry. Sukses tidak memicu cooldown.
5. Deadline tetap 1500 ms per attempt (tes yang ada tetap lulus).
6. Record ATTEMPT memuat `try` dan tidak memuat nilai lain di luar enumerasi dan bilangan bulat kecil.
7. Tes undici nyata: attempt kedua setelah request yang dibatalkan memakai koneksi `new` (memverifikasi dugaan socket dihancurkan).

**Task terpisah:** GH-81 butir 3 meminta remediasi publisher dibuat sebagai task terpisah dengan profil latensi dan pool sebelum/sesudah. Usulan: issue baru "Publisher stall recovery" yang merujuk GH-81, #28 dan #63, memuat bagian A dan C ini.

## 3. Bagian C: perubahan aturan kualifikasi (PR ke `main`)

**Prinsip:** gate harus menguji hal yang penting bagi produk, yaitu publikasi yang gagal pulih dengan cepat dan hint tiba tepat waktu, bukan bahwa penyedia tidak pernah timeout satu kali pun dalam satu run.

**Aturan yang diusulkan (semuanya perlu persetujuan owner):**
1. Setiap attempt transport yang gagal harus diikuti outcome `marked` untuk room dan versi yang sama dalam **R** detik. Usulan **R = 10**. Alasan: setelah A, perkiraan pemulihan sekitar 2 detik; R memberi margin untuk gate yang berjalan di runner lambat. Tanpa pemulihan yang teramati, workload gagal.
2. Jumlah attempt transport gagal per workload paling banyak **F**. Usulan **F = 3**. Alasan: laju terobservasi sekitar satu per 131 publish; batas ini mencegah rentetan kegagalan yang pulih satu per satu lolos tanpa terlihat.
3. Tidak berubah: `providerStatus === 0`, `http.nonOkCount === 0`, `omittedFailures === 0`, semua pemeriksaan cleanup, evidence dan kecocokan DB (`transportProblems`).
4. `counts.providerTransport` (dihitung supervisor dari log) harus sama dengan jumlah failure yang tercatat dan tidak lebih dari F.
5. Verdict menyebut jumlah timeout yang pulih, misalnya "PASSED WITH 1 RECOVERED PROVIDER TIMEOUT", dan evidence menyimpan setiap failure beserta waktu pemulihan. Timeout yang pulih tidak disembunyikan.
6. Versi aturan dicatat di evidence agar run lama dan baru tidak tercampur.

**Perubahan kode:** `stableWorkload` (`qualification.cjs:547`) mengganti dua syarat nol-kegagalan dengan `transportRecovered(result)`; aggregator (`transport-diagnostics.cjs`) sudah menyimpan outcome `marked` dengan `observedAfterFailureMs` per failure, jadi data pemulihan tersedia tanpa pelacakan baru. Ringkasan dan `docs/cine026-hosted-qualification.md` ikut diperbarui. Tes `qualification.test.cjs` dan `workload-supervision.test.cjs` yang kini menegaskan bahwa satu `client_deadline` selalu gagal diubah menjadi kasus: pulih dalam R lulus, tidak pulih gagal, melebihi F gagal, ada `providerStatus` gagal.

**Risiko:** ini melonggarkan satu gate dan bisa menutupi regresi nyata. Mitigasi: batas F dan R, nol toleransi untuk status HTTP, tampilan eksplisit di verdict, dan review independen sebelum diadopsi (kontrak GH-81 mensyaratkan review independen untuk SLO). Tidak berlaku mundur: run di 45abb39, c846995 dan a223b31 tidak dinilai ulang sebagai lulus. Sebagai informasi saja, aturan baru bisa dijalankan offline terhadap artefak lama (hasilnya hanya pembanding, bukan kualifikasi).

## 4. Urutan kerja setelah persetujuan

1. Owner memutuskan: D1 menyetujui A1, D2 menyetujui atau mengganti F dan R, D3 menetapkan siapa reviewer independen untuk C.
2. Buat issue task terpisah (lihat bagian A), posting CLAIM di #28, lalu kerjakan A di cabang dari `feature/cine-026-063-integration` dan C di cabang dari `main`.
3. Verifikasi lokal: tes unit publisher, tes harness, tes undici nyata, `tsc` dan eslint pada file berubah.
4. Merge A, repin C ke SHA kandidat baru (seperti #97 dan #99).
5. Jalankan Gate A, B, C chromium, firefox dan webkit di SHA baru, satu per satu, masing-masing dengan izin owner, lalu aggregate. Hasil di a223b31 dan sebelumnya tidak berlaku untuk SHA baru.
6. Bukti sebelum/sesudah (GH-81 butir 4): ekor latensi attempt, jumlah dan waktu pemulihan timeout, durasi penahanan lock/pool dari record ATTEMPT dan OUTBOX.

## 5. Yang tidak dijamin

- Tidak ada jaminan gate lulus. Jika stall melebihi 3 detik atau terjadi dua kali berturut-turut, perilaku kembali ke kondisi sekarang dan gate gagal.
- Penyebab stall (provider, jaringan runner, atau koneksi) tetap belum terbukti; rancangan ini membuatnya tidak lagi menggagalkan gate ketika pulih cepat, tidak menjelaskannya.
- Cold-path (GH-81) tetap NOT QUALIFIED; ini bukan kualifikasi cold-path.
- Sync Notion tetap BLOCKED.
