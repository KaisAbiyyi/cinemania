/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
/**
 * Idempotent Neon / standard PostgreSQL migration runner for CineMatch (001-006).
 *
 * Usage:
 *   DATABASE_URL="postgresql://..." npm run db:migrate -- --dry-run
 *   DATABASE_URL="postgresql://..." npm run db:migrate -- --confirm-host=<hostname>
 *
 * Safety invariants (AGENTS.md):
 * - Never prints credentials or raw DATABASE_URL.
 * - Refuses to write without explicit --confirm-host=<target-hostname> matching DATABASE_URL.
 * - Creates minimal compatibility roles/schemas idempotently so canonical 001-006 SQL runs
 *   unmodified on pure Neon PostgreSQL (including non-superuser neondb_owner roles).
 * - Applies each migration inside its own transaction and records SHA-256 checksums in
 *   public.schema_migrations so re-runs are strictly idempotent and tamper-evident.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");

const REPO_ROOT = path.resolve(__dirname, "../..");
const MIGRATIONS_DIR = path.join(REPO_ROOT, "src/db/migrations");
const SUPABASE_CA_PATH = path.join(REPO_ROOT, "src/db/supabase-root-ca.crt");

const CANONICAL_MIGRATIONS = [
  "001_create_room_schema.sql",
  "002_guest_capability_sessions.sql",
  "003_round_roster_freeze.sql",
  "004_vote_operation_idempotency.sql",
  "005_realtime_authorization.sql",
  "006_cinematch_security_hardening.sql",
];

/**
 * Minimal compatibility prerequisites required by canonical 001-006 migrations on vanilla
 * PostgreSQL / Neon (where Supabase's pre-provisioned roles and auth/realtime schemas do
 * not exist). Handles non-superuser roles (such as Neon's neondb_owner) gracefully by
 * falling back to NOLOGIN without BYPASSRLS when SUPERUSER is unavailable.
 */
const COMPATIBILITY_PREREQS_SQL = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    BEGIN
      CREATE ROLE service_role NOLOGIN BYPASSRLS;
    EXCEPTION WHEN insufficient_privilege THEN
      CREATE ROLE service_role NOLOGIN;
    END;
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $f$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $f$;

CREATE SCHEMA IF NOT EXISTS realtime;
CREATE TABLE IF NOT EXISTS realtime.messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  topic text,
  extension text
);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE FUNCTION realtime.topic() RETURNS text LANGUAGE sql STABLE AS
  $f$ SELECT current_setting('realtime.topic', true) $f$;

GRANT USAGE ON SCHEMA auth, realtime TO anon, authenticated, service_role;
GRANT SELECT, INSERT ON realtime.messages TO authenticated;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  name text NOT NULL,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
`;

function isLoopbackHost(hostname) {
  const lower = hostname.trim().toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function isSupabaseHost(hostname) {
  const lower = hostname.trim().toLowerCase();
  return lower.endsWith(".supabase.co") || lower.endsWith(".supabase.com");
}

function isNeonHost(hostname) {
  const lower = hostname.trim().toLowerCase();
  return lower.endsWith(".neon.tech");
}

function parseArgs(argv) {
  let dryRun = false;
  let confirmHost = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--confirm-host") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) {
        throw new Error("--confirm-host requires a hostname value.");
      }
      confirmHost = value.trim();
    } else if (arg.startsWith("--confirm-host=")) {
      const value = arg.slice("--confirm-host=".length).trim();
      if (!value) {
        throw new Error("--confirm-host requires a non-empty hostname value.");
      }
      confirmHost = value;
    } else {
      throw new Error(`Unknown flag: ${arg}. Supported flags: --dry-run, --confirm-host=<hostname>.`);
    }
  }

  return { dryRun, confirmHost };
}

function resolveClientConfig(databaseUrlRaw) {
  const databaseUrl = (databaseUrlRaw ?? "").trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL environment variable is required.");
  }

  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error("DATABASE_URL is not a valid PostgreSQL URI.");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use postgres:// or postgresql:// protocol.");
  }

  const host = parsed.hostname;
  const database = parsed.pathname.replace(/^\/+/, "") || "postgres";
  const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase() ?? "";
  const isSupabase = isSupabaseHost(host);
  const isNeon = isNeonHost(host);

  let ssl;
  if (!isLoopbackHost(host) && sslMode !== "disable") {
    if (isSupabase && fs.existsSync(SUPABASE_CA_PATH)) {
      ssl = {
        rejectUnauthorized: true,
        ca: fs.readFileSync(SUPABASE_CA_PATH, "utf8"),
        servername: host,
      };
    } else if (isNeon || sslMode === "require" || sslMode === "verify-full" || sslMode === "verify-ca" || !isLoopbackHost(host)) {
      ssl = {
        rejectUnauthorized: true,
        servername: host,
      };
    }
  }

  return {
    target: {
      host,
      port: Number(parsed.port || 5432),
      database,
      tlsEnabled: Boolean(ssl),
    },
    clientConfig: {
      connectionString: databaseUrl,
      connectionTimeoutMillis: 15000,
      ...(ssl ? { ssl } : {}),
    },
  };
}

function loadCanonicalMigrations(migrationsDir = MIGRATIONS_DIR) {
  return CANONICAL_MIGRATIONS.map((file) => {
    const fullPath = path.join(migrationsDir, file);
    const sql = fs.readFileSync(fullPath, "utf8");
    const version = file.slice(0, 3);
    const name = file.replace(/\.sql$/, "");
    const checksum = crypto.createHash("sha256").update(sql).digest("hex");
    return { version, name, file, sql, checksum };
  });
}

async function readLedger(client) {
  const existsRes = await client.query(
    "SELECT to_regclass('public.schema_migrations') AS ledger_regclass;"
  );
  if (!existsRes.rows[0]?.ledger_regclass) {
    return new Map();
  }
  const rowsRes = await client.query(
    "SELECT version, name, checksum FROM public.schema_migrations ORDER BY version ASC;"
  );
  const map = new Map();
  for (const row of rowsRes.rows) {
    map.set(String(row.version), {
      version: String(row.version),
      name: String(row.name),
      checksum: String(row.checksum),
    });
  }
  return map;
}

async function runMigrations({
  databaseUrl = process.env.DATABASE_URL,
  dryRun = false,
  confirmHost = null,
  migrationsDir = MIGRATIONS_DIR,
} = {}) {
  const { target, clientConfig } = resolveClientConfig(databaseUrl);
  const migrations = loadCanonicalMigrations(migrationsDir);

  if (!dryRun) {
    if (!confirmHost || confirmHost.toLowerCase() !== target.host.toLowerCase()) {
      throw new Error(
        `Refusing to apply migrations to '${target.host}/${target.database}' without explicit confirmation. ` +
          `Re-run with --confirm-host=${target.host} (or --dry-run to inspect without modifying the database).`
      );
    }
  }

  const client = new Client(clientConfig);
  await client.connect();
  try {
    const ledgerBefore = await readLedger(client);

    // Fail closed if existing schema_migrations checksums diverge from canonical files.
    for (const migration of migrations) {
      const recorded = ledgerBefore.get(migration.version);
      if (recorded && recorded.checksum !== migration.checksum) {
        throw new Error(
          `Checksum mismatch for applied migration ${migration.version} (${migration.name}): ` +
            `expected ${migration.checksum}, found ${recorded.checksum}. Refusing to proceed.`
        );
      }
    }

    const pending = migrations.filter((m) => !ledgerBefore.has(m.version));
    const skipped = migrations.filter((m) => ledgerBefore.has(m.version)).map((m) => m.file);

    if (dryRun) {
      return {
        mode: "dry-run",
        target,
        applied: [],
        skipped,
        pending: pending.map((m) => m.file),
      };
    }

    // Refuse blind replay onto a database that already has CineMatch tables without a ledger row.
    if (ledgerBefore.size === 0) {
      const existingRooms = await client.query(
        "SELECT to_regclass('public.rooms') AS rooms_regclass;"
      );
      if (existingRooms.rows[0]?.rooms_regclass) {
        throw new Error(
          "Target database already contains public.rooms without a public.schema_migrations ledger. " +
            "Refusing blind replay to protect existing data."
        );
      }
    }

    // 1. Idempotently ensure Neon/vanilla-Postgres compatibility roles, schemas, and ledger table.
    await client.query("BEGIN;");
    try {
      await client.query(COMPATIBILITY_PREREQS_SQL);
      await client.query("COMMIT;");
    } catch (error) {
      await client.query("ROLLBACK;").catch(() => {});
      throw error;
    }

    // 2. Apply each pending canonical migration in its own atomic transaction.
    const applied = [];
    for (const migration of pending) {
      await client.query("BEGIN;");
      try {
        await client.query(migration.sql);
        await client.query(
          "INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3);",
          [migration.version, migration.name, migration.checksum]
        );
        await client.query("COMMIT;");
        applied.push(migration.file);
      } catch (error) {
        await client.query("ROLLBACK;").catch(() => {});
        throw new Error(
          `Migration ${migration.file} failed and was rolled back: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    return {
      mode: "apply",
      target,
      applied,
      skipped,
      pending: [],
    };
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const { dryRun, confirmHost } = parseArgs(process.argv.slice(2));
  const summary = await runMigrations({
    databaseUrl: process.env.DATABASE_URL,
    dryRun,
    confirmHost,
  });
  console.log(JSON.stringify({ status: "OK", ...summary }, null, 2));
}

module.exports = {
  CANONICAL_MIGRATIONS,
  COMPATIBILITY_PREREQS_SQL,
  parseArgs,
  resolveClientConfig,
  loadCanonicalMigrations,
  runMigrations,
};

if (require.main === module) {
  main().catch((error) => {
    console.error("[db:migrate] ERROR:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
