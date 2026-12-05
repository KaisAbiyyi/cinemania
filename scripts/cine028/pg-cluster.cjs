/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
/**
 * CINE-028 disposable PostgreSQL cluster for Stage A rehearsals.
 *
 * Creates a brand-new cluster with `initdb` in a fresh OS temp directory, binds it to
 * 127.0.0.1 on a random high port with trust auth for loopback only, and deletes the
 * whole data directory on stop. It never connects to any existing server, hosted
 * Supabase project or Docker stack, and refuses to run when cloud database variables
 * are present in the environment, so a mistyped command cannot touch a real database.
 */
const { execFileSync, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const CLOUD_ENV = ["DATABASE_URL", "SUPABASE_PG_HOST", "SUPABASE_PG_PASSWORD", "SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_JWT_SECRET"];

function assertNoCloudTargetEnv(env = process.env) {
  const present = CLOUD_ENV.filter((name) => (env[name] ?? "").trim() !== "");
  if (present.length > 0) {
    // Names only; values are never read into logs.
    throw new Error(`CINE-028 rehearsal refuses to run with cloud database variables set: ${present.join(", ")}`);
  }
}

function exe(name) {
  return process.platform === "win32" ? `${name}.exe` : name;
}

function findPgBin() {
  const candidates = [];
  if (process.env.CINE028_PG_BIN) candidates.push(process.env.CINE028_PG_BIN);
  for (const dir of (process.env.PATH || "").split(path.delimiter)) if (dir) candidates.push(dir);
  if (process.platform === "win32") {
    const root = "C:\\Program Files\\PostgreSQL";
    if (fs.existsSync(root)) {
      for (const v of fs.readdirSync(root).sort((a, b) => Number(b) - Number(a))) candidates.push(path.join(root, v, "bin"));
    }
  } else {
    const root = "/usr/lib/postgresql";
    if (fs.existsSync(root)) {
      for (const v of fs.readdirSync(root).sort((a, b) => Number(b) - Number(a))) candidates.push(path.join(root, v, "bin"));
    }
  }
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, exe("initdb"))) && fs.existsSync(path.join(dir, exe("pg_ctl")))) return dir;
  }
  throw new Error("PostgreSQL server binaries (initdb, pg_ctl) not found; set CINE028_PG_BIN");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startCluster({ label = "cine028" } = {}) {
  assertNoCloudTargetEnv();
  const bin = findPgBin();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `cinematch-${label}-`));
  const dataDir = path.join(root, "data");
  const port = await freePort();
  const superuser = "cine028_admin";
  const run = (tool, args, opts = {}) => execFileSync(path.join(bin, exe(tool)), args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
  run("initdb", ["-D", dataDir, "-U", superuser, "--auth=trust", "--encoding=UTF8", "--no-instructions", "-c", "listen_addresses=127.0.0.1", "-c", `port=${port}`]);
  // Loopback-only trust; reject everything else.
  fs.writeFileSync(path.join(dataDir, "pg_hba.conf"), "host all all 127.0.0.1/32 trust\n");
  // TCP loopback only: no Unix socket (the distro default /var/run/postgresql is not writable
  // by unprivileged CI users, and nothing here should be reachable outside 127.0.0.1).
  fs.appendFileSync(path.join(dataDir, "postgresql.conf"), "\nunix_socket_directories = ''\nfsync = off\n");
  const logFile = path.join(root, "server.log");
  // The postmaster inherits pg_ctl's stdio; piped handles would keep execFileSync waiting
  // forever (observed on Windows), so start detaches stdio and logs to the cluster dir.
  try {
    run("pg_ctl", ["-D", dataDir, "-l", logFile, "-o", `-p ${port} -c listen_addresses=127.0.0.1`, "-w", "-t", "60", "start"], { stdio: "ignore" });
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  const version = run("psql", ["-h", "127.0.0.1", "-p", String(port), "-U", superuser, "-d", "postgres", "-tAc", "SHOW server_version"]).trim();
  const cluster = {
    bin, root, dataDir, port, superuser, version,
    url(database = "postgres", user = superuser) {
      return `postgresql://${user}@127.0.0.1:${port}/${database}`;
    },
    psql(database, sql, { user = superuser } = {}) {
      const res = spawnSync(path.join(bin, exe("psql")), ["-h", "127.0.0.1", "-p", String(port), "-U", user, "-d", database, "-v", "ON_ERROR_STOP=1", "-X", "-q", "-tA", "-f", "-"], { input: sql, encoding: "utf8" });
      if (res.status !== 0) throw new Error(`psql failed (exit ${res.status}): ${(res.stderr || "").slice(-1500)}`);
      return res.stdout.trim();
    },
    psqlStatus(database, sql) {
      const res = spawnSync(path.join(bin, exe("psql")), ["-h", "127.0.0.1", "-p", String(port), "-U", superuser, "-d", database, "-v", "ON_ERROR_STOP=1", "-X", "-q", "-tA", "-f", "-"], { input: sql, encoding: "utf8" });
      return { status: res.status, stdout: res.stdout.trim(), stderr: (res.stderr || "").trim() };
    },
    dumpSchema(database, schemas) {
      const args = ["-h", "127.0.0.1", "-p", String(port), "-U", superuser, "-d", database, "--schema-only", "--no-owner"];
      for (const s of schemas) args.push(`--schema=${s}`);
      return execFileSync(path.join(bin, exe("pg_dump")), args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
        // PG17+ emits a random per-invocation restrict token that carries no DB state.
        .replace(/^\\(?:un)?restrict .*$/gm, "");
    },
    stop() {
      try {
        run("pg_ctl", ["-D", dataDir, "-m", "fast", "-w", "-t", "60", "stop"]);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
      return !fs.existsSync(root);
    },
  };
  return cluster;
}

/**
 * Supabase-shaped prerequisites the canonical migrations expect: API roles, auth.jwt()
 * and realtime.messages/topic(). Synthetic, minimal, and only ever created inside the
 * disposable cluster. Real WebSocket/JWT enforcement is qualified separately by the
 * local Supabase Realtime CI job (tests/local-supabase/realtime-rls-qualification.cjs).
 */
const SUPABASE_PREREQS = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cine028_app') THEN CREATE ROLE cine028_app LOGIN; END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
  $f$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $f$;
CREATE SCHEMA IF NOT EXISTS realtime;
CREATE TABLE IF NOT EXISTS realtime.messages (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, topic text, extension text);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE FUNCTION realtime.topic() RETURNS text LANGUAGE sql STABLE AS
  $f$ SELECT current_setting('realtime.topic', true) $f$;
GRANT USAGE ON SCHEMA auth, realtime TO anon, authenticated, service_role;
GRANT SELECT, INSERT ON realtime.messages TO authenticated;
CREATE SCHEMA IF NOT EXISTS supabase_migrations;
CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (version text PRIMARY KEY, name text, statements text[]);
`;

function createDatabase(cluster, prefix = "cinematch_cine028") {
  const name = `${prefix}_${crypto.randomBytes(4).toString("hex")}`;
  if (!/^cinematch_cine028_[a-z0-9_]+$/.test(name)) throw new Error("Unsafe disposable database name");
  cluster.psql("postgres", `CREATE DATABASE ${name};`);
  cluster.psql(name, SUPABASE_PREREQS);
  return name;
}

module.exports = { startCluster, createDatabase, assertNoCloudTargetEnv, freePort, SUPABASE_PREREQS };
