/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
/**
 * CINE-028 Stage A — fresh migration + rollback dry-run on a disposable PostgreSQL cluster.
 *
 *   node scripts/cine028/migration-rehearsal.cjs [--out docs/artifacts/cine-028/migration-rehearsal.json]
 *
 * 1. Fresh 001 -> 006, each in its own transaction with a Supabase-shaped history row
 *    (supabase_migrations.schema_migrations), exactly the order the runbook prescribes.
 * 2. Verifies tables, key constraints, triggers, RLS, policies, API-role grants and
 *    behaviour (anon denied, authenticated self-only read, retention trigger).
 * 3. Rolls back 006_down -> 001_down (each in its own transaction, history row removed)
 *    with a real row present, then proves no CineMatch object survives.
 * 4. Re-applies 001 -> 006 and requires a byte-identical schema fingerprint.
 * 5. Records that a migration replayed outside the history ledger fails closed.
 * Output is non-PII: object names, counts, hashes, PASS/FAIL booleans.
 */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { startCluster, createDatabase } = require("./pg-cluster.cjs");

const REPO_ROOT = path.resolve(__dirname, "../..");
const MIGRATIONS_DIR = path.join(REPO_ROOT, "src/db/migrations");
const UP = [
  "001_create_room_schema.sql",
  "002_guest_capability_sessions.sql",
  "003_round_roster_freeze.sql",
  "004_vote_operation_idempotency.sql",
  "005_realtime_authorization.sql",
  "006_cinematch_security_hardening.sql",
];
const DOWN = [
  "006_down_cinematch_security_hardening.sql",
  "005_down_realtime_authorization.sql",
  "004_down_vote_operation_idempotency.sql",
  "003_down_round_roster_freeze.sql",
  "002_down_guest_capability_sessions.sql",
  "001_down_room_schema.sql",
];
const PUBLIC_TABLES = ["rooms", "room_participants", "rounds", "candidates", "votes", "room_events", "guest_capability_sessions", "round_participants"];
const PRIVATE_TABLES = ["room_request_limits"];
const FUNCTIONS = ["get_room_by_code", "enforce_room_retention", "prevent_vote_mutation", "prevent_vote_delete_except_room_purge", "is_current_user_room_participant"];
const TYPES = ["room_status", "participant_role", "round_status", "vote_type"];

function read(file) {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
  return { file, sql, sha256: crypto.createHash("sha256").update(sql).digest("hex") };
}

function sqlLiteral(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function applyUp(cluster, db, migration) {
  const version = migration.file.slice(0, 3);
  const applied = cluster.psql(db, `SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = ${sqlLiteral(version)};`);
  if (applied !== "0") return { file: migration.file, skipped: true };
  cluster.psql(db, `BEGIN;\n${migration.sql}\nINSERT INTO supabase_migrations.schema_migrations (version, name, statements) VALUES (${sqlLiteral(version)}, ${sqlLiteral(migration.file.replace(/\.sql$/, ""))}, ARRAY[${sqlLiteral("sha256:" + migration.sha256)}]);\nCOMMIT;`);
  return { file: migration.file, skipped: false };
}

function applyDown(cluster, db, migration) {
  const version = migration.file.slice(0, 3);
  cluster.psql(db, `BEGIN;\n${migration.sql}\nDELETE FROM supabase_migrations.schema_migrations WHERE version = ${sqlLiteral(version)};\nCOMMIT;`);
}

function inventory(cluster, db) {
  const q = (sql) => cluster.psql(db, sql);
  const tables = q(`SELECT string_agg(n.nspname || '.' || c.relname || ':' || c.relrowsecurity, ',' ORDER BY n.nspname, c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND ((n.nspname = 'public' AND c.relname = ANY(ARRAY[${PUBLIC_TABLES.map(sqlLiteral).join(",")}]))
      OR (n.nspname = 'cinematch_private' AND c.relname = ANY(ARRAY[${PRIVATE_TABLES.map(sqlLiteral).join(",")}])));`);
  const functions = q(`SELECT coalesce(string_agg(DISTINCT n.nspname || '.' || p.proname, ',' ORDER BY n.nspname || '.' || p.proname), '') FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public','cinematch_private') AND p.proname = ANY(ARRAY[${FUNCTIONS.map(sqlLiteral).join(",")}]);`);
  const types = q(`SELECT coalesce(string_agg(t.typname, ',' ORDER BY t.typname), '') FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = ANY(ARRAY[${TYPES.map(sqlLiteral).join(",")}]);`);
  const privateSchema = q(`SELECT count(*) FROM pg_namespace WHERE nspname = 'cinematch_private';`);
  const realtimePolicies = q(`SELECT coalesce(string_agg(policyname, ',' ORDER BY policyname), '') FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'messages';`);
  const publicPolicies = q(`SELECT coalesce(string_agg(tablename || '.' || policyname, ',' ORDER BY tablename, policyname), '') FROM pg_policies WHERE schemaname = 'public';`);
  const triggers = q(`SELECT coalesce(string_agg(c.relname || '.' || t.tgname, ',' ORDER BY c.relname, t.tgname), '') FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND n.nspname = 'public';`);
  const constraints = q(`SELECT coalesce(string_agg(conrelid::regclass::text || ':' || contype::text || ':' || conname, ',' ORDER BY conrelid::regclass::text, conname), '') FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname IN ('public','cinematch_private');`);
  const history = q(`SELECT coalesce(string_agg(version || ':' || name, ',' ORDER BY version), '') FROM supabase_migrations.schema_migrations;`);
  return {
    tables: tables ? tables.split(",") : [],
    functions: functions ? functions.split(",") : [],
    types: types ? types.split(",") : [],
    privateSchemaPresent: privateSchema === "1",
    realtimePolicies: realtimePolicies ? realtimePolicies.split(",") : [],
    publicPolicies: publicPolicies ? publicPolicies.split(",") : [],
    triggers: triggers ? triggers.split(",") : [],
    constraintCount: constraints ? constraints.split(",").length : 0,
    constraints: constraints ? constraints.split(",") : [],
    history: history ? history.split(",") : [],
  };
}

function grantsMatrix(cluster, db) {
  const rows = [];
  const all = [...PUBLIC_TABLES.map((t) => `public.${t}`), ...PRIVATE_TABLES.map((t) => `cinematch_private.${t}`)];
  for (const role of ["anon", "authenticated", "service_role", "cine028_app"]) {
    for (const table of all) {
      const out = cluster.psql(db, `SELECT has_table_privilege(${sqlLiteral(role)}, ${sqlLiteral(table)}, 'SELECT')::text || ',' ||
        has_table_privilege(${sqlLiteral(role)}, ${sqlLiteral(table)}, 'INSERT')::text || ',' ||
        has_table_privilege(${sqlLiteral(role)}, ${sqlLiteral(table)}, 'UPDATE')::text || ',' ||
        has_table_privilege(${sqlLiteral(role)}, ${sqlLiteral(table)}, 'DELETE')::text;`);
      const [select, insert, update, del] = out.split(",").map((v) => v === "true");
      rows.push({ role, table, select, insert, update, delete: del });
    }
  }
  const schemaUsage = {};
  for (const role of ["anon", "authenticated", "service_role", "cine028_app"]) {
    schemaUsage[role] = cluster.psql(db, `SELECT has_schema_privilege(${sqlLiteral(role)}, 'cinematch_private', 'USAGE');`) === "t";
  }
  return { rows, schemaUsage };
}

function behaviourChecks(cluster, db) {
  const results = {};
  const roomId = "00000000-0000-4000-8000-000000000281";
  const p1 = "00000000-0000-4000-8000-0000000002a1";
  const p2 = "00000000-0000-4000-8000-0000000002a2";
  cluster.psql(db, `INSERT INTO public.rooms (id, code) VALUES ('${roomId}', 'C028AA');
    INSERT INTO public.room_participants (room_id, participant_id, display_name, role) VALUES ('${roomId}', '${p1}', 'Synthetic A', 'HOST'), ('${roomId}', '${p2}', 'Synthetic B', 'MEMBER');`);
  // anon: no table privilege at all.
  const anon = cluster.psqlStatus(db, `SET ROLE anon; SELECT count(*) FROM public.rooms;`);
  results.anonRoomsDenied = anon.status !== 0 && /permission denied/i.test(anon.stderr);
  const anonPrivate = cluster.psqlStatus(db, `SET ROLE anon; SELECT count(*) FROM cinematch_private.room_request_limits;`);
  results.anonPrivateDenied = anonPrivate.status !== 0 && /permission denied/i.test(anonPrivate.stderr);
  const authPrivate = cluster.psqlStatus(db, `SET ROLE authenticated; SELECT count(*) FROM cinematch_private.room_request_limits;`);
  results.authenticatedPrivateDenied = authPrivate.status !== 0 && /permission denied/i.test(authPrivate.stderr);
  // authenticated with participant JWT claims: RLS returns only its own participant row.
  const selfRead = cluster.psqlStatus(db, `BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${p1}","role":"authenticated"}', true);
    SELECT count(*) FROM public.room_participants; COMMIT;`);
  results.authenticatedSelfOnlyParticipants = selfRead.status === 0 && selfRead.stdout.split("\n").pop() === "1";
  const writeDenied = cluster.psqlStatus(db, `BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${p1}","role":"authenticated"}', true);
    UPDATE public.rooms SET code = 'HACKED' WHERE id = '${roomId}'; COMMIT;`);
  results.authenticatedWriteDenied = writeDenied.status !== 0 && /permission denied/i.test(writeDenied.stderr);
  const noClaims = cluster.psqlStatus(db, `BEGIN; SET LOCAL ROLE authenticated; SELECT count(*) FROM public.room_participants; COMMIT;`);
  results.authenticatedWithoutClaimsSeesNothing = noClaims.status === 0 && noClaims.stdout.split("\n").pop() === "0";
  // A freshly created login role without explicit grants cannot read application tables.
  const appRole = cluster.psqlStatus(db, `SET ROLE cine028_app; SELECT count(*) FROM public.rooms;`);
  results.ungrantedRunnerRoleDenied = appRole.status !== 0 && /permission denied/i.test(appRole.stderr);
  // Retention trigger (L-064): a live room cannot be deleted; EXPIRED past expires_at can.
  const liveDelete = cluster.psqlStatus(db, `DELETE FROM public.rooms WHERE id = '${roomId}';`);
  results.retentionBlocksLiveDelete = liveDelete.status !== 0;
  cluster.psql(db, `UPDATE public.rooms SET status = 'EXPIRED', expires_at = CURRENT_TIMESTAMP - interval '1 second' WHERE id = '${roomId}';`);
  const expiredDelete = cluster.psqlStatus(db, `DELETE FROM public.rooms WHERE id = '${roomId}';`);
  results.retentionAllowsExpiredDelete = expiredDelete.status === 0;
  results.cascadeRemovedParticipants = cluster.psql(db, `SELECT count(*) FROM public.room_participants WHERE room_id = '${roomId}';`) === "0";
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const out = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : null;
  const up = UP.map(read);
  const down = DOWN.map(read);
  const startedAt = new Date().toISOString();
  const cluster = await startCluster({ label: "cine028-mig" });
  const report = { task: "CINE-028", check: "fresh-migration-and-rollback-dry-run", startedAt, postgres: cluster.version, migrations: up.map(({ file, sha256 }) => ({ file, sha256 })), downMigrations: down.map(({ file, sha256 }) => ({ file, sha256 })) };
  let clusterRemoved = false;
  try {
    const db = createDatabase(cluster);
    // 1. Fresh forward apply.
    report.forward = up.map((m) => applyUp(cluster, db, m));
    assert.ok(report.forward.every((r) => !r.skipped), "fresh database must apply every migration");
    const first = inventory(cluster, db);
    report.afterForward = first;
    assert.equal(first.history.length, 6, "history must record 001..006");
    assert.equal(first.tables.length, PUBLIC_TABLES.length + PRIVATE_TABLES.length, "all CineMatch tables must exist");
    assert.ok(first.tables.every((t) => t.endsWith(":true")), "RLS must be enabled on every CineMatch table");
    assert.equal(first.realtimePolicies.length, 3, "three realtime.messages policies");
    assert.ok(first.privateSchemaPresent);
    assert.ok(first.constraints.some((c) => c.endsWith(":uq_room_event_version")), "outbox version uniqueness");
    assert.ok(first.triggers.some((t) => t.startsWith("rooms.")), "room retention trigger");
    const firstFingerprint = crypto.createHash("sha256").update(cluster.dumpSchema(db, ["public", "cinematch_private"])).digest("hex");
    report.forwardSchemaSha256 = firstFingerprint;

    // 2. Role isolation.
    const grants = grantsMatrix(cluster, db);
    report.grants = grants;
    const deny = (role) => grants.rows.filter((r) => r.role === role).every((r) => !r.insert && !r.update && !r.delete);
    report.roleIsolation = {
      anonHasNoPrivilege: grants.rows.filter((r) => r.role === "anon").every((r) => !r.select && !r.insert && !r.update && !r.delete),
      authenticatedReadOnly: deny("authenticated"),
      authenticatedSelectTables: grants.rows.filter((r) => r.role === "authenticated" && r.select).map((r) => r.table),
      serviceRoleFullOnApplicationTables: grants.rows.filter((r) => r.role === "service_role").every((r) => r.select && r.insert && r.update && r.delete),
      ungrantedRunnerHasNoPrivilege: grants.rows.filter((r) => r.role === "cine028_app").every((r) => !r.select && !r.insert && !r.update && !r.delete),
      privateSchemaUsage: grants.schemaUsage,
    };
    assert.ok(report.roleIsolation.anonHasNoPrivilege, "anon must have no table privilege");
    assert.ok(report.roleIsolation.authenticatedReadOnly, "authenticated must not write");
    assert.ok(report.roleIsolation.serviceRoleFullOnApplicationTables, "service_role is the server authority");
    assert.ok(report.roleIsolation.ungrantedRunnerHasNoPrivilege);
    assert.deepEqual(grants.schemaUsage, { anon: false, authenticated: false, service_role: true, cine028_app: false });
    report.behaviour = behaviourChecks(cluster, db);
    for (const [k, v] of Object.entries(report.behaviour)) assert.equal(v, true, `behaviour check ${k}`);

    // 3. Replay outside the ledger fails closed (migrations are not individually re-runnable).
    const replay = cluster.psqlStatus(db, `BEGIN;\n${up[0].sql}\nCOMMIT;`);
    report.replayWithoutLedgerFailsClosed = replay.status !== 0;
    assert.ok(report.replayWithoutLedgerFailsClosed);
    report.ledgerGuardSkipsAppliedMigrations = up.map((m) => applyUp(cluster, db, m)).every((r) => r.skipped);
    assert.ok(report.ledgerGuardSkipsAppliedMigrations);
    assert.equal(crypto.createHash("sha256").update(cluster.dumpSchema(db, ["public", "cinematch_private"])).digest("hex"), firstFingerprint, "failed replay must leave schema unchanged");

    // 4. Rollback with live data present.
    cluster.psql(db, `INSERT INTO public.rooms (id, code) VALUES ('00000000-0000-4000-8000-000000000282', 'C028BB');`);
    for (const m of down) applyDown(cluster, db, m);
    const afterDown = inventory(cluster, db);
    report.afterRollback = afterDown;
    assert.deepEqual(afterDown.tables, [], "no CineMatch table may survive rollback");
    assert.deepEqual(afterDown.types, [], "no CineMatch enum may survive rollback");
    assert.deepEqual(afterDown.functions, [], "no CineMatch function may survive rollback");
    assert.equal(afterDown.privateSchemaPresent, false);
    assert.deepEqual(afterDown.realtimePolicies, []);
    assert.deepEqual(afterDown.publicPolicies, []);
    assert.deepEqual(afterDown.history, []);

    // 5. Re-apply and compare.
    report.reapply = up.map((m) => applyUp(cluster, db, m));
    assert.ok(report.reapply.every((r) => !r.skipped));
    const second = inventory(cluster, db);
    report.reapplySchemaSha256 = crypto.createHash("sha256").update(cluster.dumpSchema(db, ["public", "cinematch_private"])).digest("hex");
    report.reapplyIdenticalSchema = report.reapplySchemaSha256 === firstFingerprint;
    report.reapplyEmptyData = cluster.psql(db, "SELECT count(*) FROM public.rooms;") === "0";
    assert.ok(report.reapplyIdenticalSchema, "re-applied schema must equal the first apply");
    assert.ok(report.reapplyEmptyData);
    assert.deepEqual(second.history, first.history);
    report.verdict = "PASS";
  } catch (error) {
    report.verdict = "FAIL";
    report.error = error instanceof Error ? error.message.slice(0, 2000) : String(error);
    process.exitCode = 1;
  } finally {
    clusterRemoved = cluster.stop();
    report.disposableClusterRemoved = clusterRemoved;
    report.finishedAt = new Date().toISOString();
  }
  const json = JSON.stringify(report, null, 2);
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, json + "\n");
  }
  console.log(JSON.stringify({ verdict: report.verdict, postgres: report.postgres, forwardSchemaSha256: report.forwardSchemaSha256, reapplyIdenticalSchema: report.reapplyIdenticalSchema, behaviour: report.behaviour, disposableClusterRemoved: clusterRemoved, error: report.error }, null, 2));
}

main().catch((error) => {
  console.error("CINE-028 migration rehearsal crashed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
