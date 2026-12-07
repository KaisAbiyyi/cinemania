// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const migrateNeon = require("../../scripts/db/migrate-neon.cjs") as {
  CANONICAL_MIGRATIONS: string[];
  parseArgs: (argv: string[]) => { dryRun: boolean; confirmHost: string | null };
  resolveClientConfig: (url: string | undefined) => {
    target: { host: string; port: number; database: string; tlsEnabled: boolean };
    clientConfig: { connectionString: string; ssl?: { rejectUnauthorized: boolean; servername: string; ca?: string } };
  };
  runMigrations: (options: { databaseUrl?: string; dryRun?: boolean; confirmHost?: string | null }) => Promise<unknown>;
};

describe("GH-120 Neon PostgreSQL migration runner (scripts/db/migrate-neon.cjs)", () => {
  it("lists all 6 canonical migrations in strict order", () => {
    expect(migrateNeon.CANONICAL_MIGRATIONS).toEqual([
      "001_create_room_schema.sql",
      "002_guest_capability_sessions.sql",
      "003_round_roster_freeze.sql",
      "004_vote_operation_idempotency.sql",
      "005_realtime_authorization.sql",
      "006_cinematch_security_hardening.sql",
    ]);
  });

  it("parses --dry-run and --confirm-host flags and rejects unknown flags", () => {
    expect(migrateNeon.parseArgs([])).toEqual({ dryRun: false, confirmHost: null });
    expect(migrateNeon.parseArgs(["--dry-run"])).toEqual({ dryRun: true, confirmHost: null });
    expect(migrateNeon.parseArgs(["--confirm-host=ep-demo.aws.neon.tech"])).toEqual({
      dryRun: false,
      confirmHost: "ep-demo.aws.neon.tech",
    });
    expect(migrateNeon.parseArgs(["--confirm-host", "ep-demo.aws.neon.tech"])).toEqual({
      dryRun: false,
      confirmHost: "ep-demo.aws.neon.tech",
    });
    expect(() => migrateNeon.parseArgs(["--confirm-host"])).toThrow(/requires a hostname/);
    expect(() => migrateNeon.parseArgs(["--force"])).toThrow(/Unknown flag/);
  });

  it("configures strict system-CA TLS for Neon hosts without forcing Supabase CA", () => {
    const host = "ep-shiny-brook-123456-pooler.us-east-2.aws.neon.tech";
    const resolved = migrateNeon.resolveClientConfig(
      `postgresql://neondb_owner:synthetic@${host}/neondb?sslmode=require`
    );
    expect(resolved.target).toEqual({
      host,
      port: 5432,
      database: "neondb",
      tlsEnabled: true,
    });
    expect(resolved.clientConfig.ssl).toEqual({
      rejectUnauthorized: true,
      servername: host,
    });
    expect(resolved.clientConfig.ssl?.ca).toBeUndefined();
  });

  it("disables TLS for loopback PostgreSQL URIs", () => {
    const resolved = migrateNeon.resolveClientConfig("postgresql://postgres@127.0.0.1:5432/cinematch_test");
    expect(resolved.target.tlsEnabled).toBe(false);
    expect(resolved.clientConfig.ssl).toBeUndefined();
  });

  it("refuses to run without explicit --confirm-host matching DATABASE_URL host", async () => {
    const neonUrl = "postgresql://neondb_owner:synthetic@ep-prod-123.us-east-2.aws.neon.tech/neondb?sslmode=require";
    await expect(
      migrateNeon.runMigrations({ databaseUrl: neonUrl, dryRun: false, confirmHost: null })
    ).rejects.toThrow(/without explicit confirmation/);
    await expect(
      migrateNeon.runMigrations({
        databaseUrl: neonUrl,
        dryRun: false,
        confirmHost: "wrong-host.aws.neon.tech",
      })
    ).rejects.toThrow(/without explicit confirmation/);
  });
});
