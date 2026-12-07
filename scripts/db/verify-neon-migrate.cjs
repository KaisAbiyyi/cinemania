/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
/**
 * GH-120 Fresh Neon-equivalent Migration Verification (disposable vanilla PostgreSQL).
 *
 * Proves that `scripts/db/migrate-neon.cjs` succeeds 100% on a completely blank PostgreSQL
 * database (NO pre-created Supabase roles, NO auth/realtime schemas) using a non-superuser
 * CREATEROLE database owner matching Neon's `neondb_owner` privilege model, and that a
 * second invocation is a clean idempotent no-op.
 */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { startCluster } = require("../cine028/pg-cluster.cjs");
const { runMigrations } = require("./migrate-neon.cjs");

async function main() {
  const cluster = await startCluster({ label: "gh120-neon-mig" });
  const dbName = `cinematch_neon_${crypto.randomBytes(4).toString("hex")}`;
  const ownerRole = "neondb_owner_sim";
  try {
    // Simulate Neon's non-superuser owner role (NOSUPERUSER, CREATEROLE, CREATEDB).
    cluster.psql("postgres", `CREATE ROLE ${ownerRole} LOGIN NOSUPERUSER CREATEROLE CREATEDB;`);
    cluster.psql("postgres", `CREATE DATABASE ${dbName} OWNER ${ownerRole};`);

    const url = cluster.url(dbName, ownerRole);

    // 1. Refuse write without --confirm-host matching 127.0.0.1.
    let refused = false;
    try {
      await runMigrations({ databaseUrl: url, dryRun: false, confirmHost: null });
    } catch (error) {
      refused = /without explicit confirmation/i.test(String(error));
    }
    assert.equal(refused, true, "runner must refuse to write without explicit host confirmation");

    // 2. Dry-run reports all 6 migrations pending and writes nothing.
    const dry = await runMigrations({ databaseUrl: url, dryRun: true });
    assert.equal(dry.mode, "dry-run");
    assert.equal(dry.pending.length, 6, "dry-run must report all 6 migrations pending");
    assert.equal(cluster.psql(dbName, "SELECT to_regclass('public.rooms') IS NULL;"), "t");

    // 3. First apply on blank non-superuser DB applies 001..006 cleanly.
    const first = await runMigrations({ databaseUrl: url, dryRun: false, confirmHost: "127.0.0.1" });
    assert.equal(first.applied.length, 6, "first apply must apply all 6 canonical migrations");
    assert.equal(first.skipped.length, 0);

    // 4. Verify CineMatch tables, RLS, and schema_migrations ledger.
    const tableCount = Number(
      cluster.psql(
        dbName,
        `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = 'r' AND c.relrowsecurity = true AND (
           (n.nspname = 'public' AND c.relname IN ('rooms','room_participants','rounds','candidates','votes','room_events','guest_capability_sessions','round_participants'))
           OR (n.nspname = 'cinematch_private' AND c.relname = 'room_request_limits')
         );`
      )
    );
    assert.equal(tableCount, 9, "all 9 CineMatch tables must exist with RLS enabled");

    const ledgerCount = Number(cluster.psql(dbName, "SELECT count(*) FROM public.schema_migrations;"));
    assert.equal(ledgerCount, 6, "public.schema_migrations must record versions 001..006");

    // 5. Idempotent second run skips all 6 migrations without error.
    const second = await runMigrations({ databaseUrl: url, dryRun: false, confirmHost: "127.0.0.1" });
    assert.equal(second.applied.length, 0, "second run must apply 0 migrations");
    assert.equal(second.skipped.length, 6, "second run must skip all 6 migrations");

    console.log(
      JSON.stringify(
        {
          verdict: "PASS",
          postgres: cluster.version,
          ownerRole: "NOSUPERUSER CREATEROLE CREATEDB",
          appliedFirstRun: first.applied.length,
          skippedSecondRun: second.skipped.length,
          rlsTablesVerified: tableCount,
          ledgerRows: ledgerCount,
        },
        null,
        2
      )
    );
  } finally {
    cluster.stop();
  }
}

main().catch((error) => {
  console.error("[verify-neon-migrate] FAIL:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
