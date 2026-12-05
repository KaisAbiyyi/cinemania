import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createRobotsConfig } from "@/app/robots";
import { createSiteMetadata, getConfiguredSiteUrl, isPreviewDeployment } from "@/lib/metadata";
import { parseSweepArgs } from "../../scripts/room-lifecycle-sweep";

const ROOT = path.resolve(__dirname, "../..");
const MATRIX = fs.readFileSync(path.join(ROOT, "docs/ops/production-env-matrix.md"), "utf8");

type EnvClass = "public" | "server-secret" | "server-config" | "platform" | "test-only";

function parseMatrix(): Map<string, EnvClass> {
  const section = MATRIX.slice(MATRIX.indexOf("## Matrix"), MATRIX.indexOf("## Vercel scoping rules"));
  const rows = new Map<string, EnvClass>();
  for (const line of section.split("\n")) {
    const m = /^\| `([A-Z0-9_]+)` \| (public|server-secret|server-config|platform|test-only) \|/.exec(line);
    if (m) rows.set(m[1], m[2] as EnvClass);
  }
  return rows;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const SOURCES = [
  ...walk(path.join(ROOT, "src")),
  path.join(ROOT, "scripts/realtime-worker.ts"),
  path.join(ROOT, "scripts/room-lifecycle-sweep.ts"),
  path.join(ROOT, "next.config.ts"),
];

function referencedEnvNames(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const add = (name: string, file: string) => found.set(name, [...(found.get(name) ?? []), path.relative(ROOT, file)]);
  for (const file of SOURCES) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) add(m[1], file);
    // metadata.ts / robots.ts read an injected `env` record.
    for (const m of text.matchAll(/\benv\.((?:VERCEL|NEXT_PUBLIC)[A-Z0-9_]*)/g)) add(m[1], file);
  }
  return found;
}

describe("CINE-028 production environment matrix", () => {
  const matrix = parseMatrix();
  const referenced = referencedEnvNames();

  it("parses a non-trivial matrix", () => {
    expect(matrix.size).toBeGreaterThanOrEqual(30);
  });

  it("documents every environment variable the server, worker and sweep read", () => {
    const undocumented = [...referenced.keys()].filter((name) => !matrix.has(name)).sort();
    expect(undocumented).toEqual([]);
  });

  it("classes every NEXT_PUBLIC_* variable as public and no secret as NEXT_PUBLIC_*", () => {
    for (const [name, cls] of matrix) {
      if (name.startsWith("NEXT_PUBLIC_")) expect(cls, name).toBe("public");
      if (cls === "public") expect(name.startsWith("NEXT_PUBLIC_"), name).toBe(true);
    }
  });

  it("never references a server secret from a client component", () => {
    const secrets = [...matrix].filter(([, cls]) => cls === "server-secret").map(([name]) => name);
    const offenders: string[] = [];
    for (const file of SOURCES) {
      const text = fs.readFileSync(file, "utf8");
      if (!/^\s*["']use client["']/.test(text)) continue;
      for (const name of secrets) if (new RegExp(`\\b${name}\\b`).test(text)) offenders.push(`${path.relative(ROOT, file)}:${name}`);
    }
    expect(offenders).toEqual([]);
  });

  it("keeps only placeholder values for secrets in .env.example", () => {
    const example = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
    const secrets = new Set([...matrix].filter(([, cls]) => cls === "server-secret").map(([name]) => name));
    const bad: string[] = [];
    for (const raw of example.split("\n")) {
      const line = raw.replace(/^#\s*/, "").trim();
      const m = /^([A-Z][A-Z0-9_]+)=(.*)$/.exec(line);
      if (!m || !secrets.has(m[1])) continue;
      const value = m[2].trim();
      const placeholder = value === "" || /your_|<[^>]+>|_here$/i.test(value);
      if (!placeholder) bad.push(m[1]);
    }
    expect(bad).toEqual([]);
  });

  it("keeps test-only switches out of production defaults", () => {
    for (const [name, cls] of matrix) if (cls === "test-only") expect(MATRIX).toContain(`\`${name}\` | test-only | **must be unset**`);
  });
});

describe("CINE-028 preview safety (canonical / robots)", () => {
  const previewEnv = { VERCEL: "1", VERCEL_ENV: "preview", VERCEL_URL: "cinemania-git-feature.vercel.app", NEXT_PUBLIC_SITE_URL: "https://cinematch.example.org" };

  it("forces Disallow: / on previews even when a site URL leaks into Preview", () => {
    expect(isPreviewDeployment(previewEnv)).toBe(true);
    expect(createRobotsConfig(previewEnv)).toEqual({ rules: [{ userAgent: "*", disallow: "/" }] });
  });

  it("marks previews noindex", () => {
    const meta = createSiteMetadata(previewEnv);
    expect(meta.robots).toMatchObject({ index: false });
  });

  it("never canonicalizes to an ephemeral preview host", () => {
    expect(getConfiguredSiteUrl({ VERCEL_ENV: "preview", VERCEL_URL: "cinemania-git-x.vercel.app" })).toBeUndefined();
  });

  it("uses NEXT_PUBLIC_SITE_URL as canonical host on production", () => {
    const env = { VERCEL_ENV: "production", VERCEL_URL: "cinemania-abc.vercel.app", NEXT_PUBLIC_SITE_URL: "https://cinematch.example.org" };
    expect(getConfiguredSiteUrl(env)?.origin).toBe("https://cinematch.example.org");
    expect(createRobotsConfig(env)).toMatchObject({ host: "https://cinematch.example.org" });
  });

  it("rejects placeholder canonical hosts", () => {
    expect(getConfiguredSiteUrl({ NEXT_PUBLIC_SITE_URL: "https://example.com" })).toBeUndefined();
  });
});

describe("CINE-028 room lifecycle sweep CLI arguments", () => {
  it("defaults to a single sweep", () => {
    expect(parseSweepArgs([])).toEqual({ dryRun: false, loopMs: null, retentionSeconds: undefined });
  });

  it("accepts dry-run, loop and retention flags", () => {
    expect(parseSweepArgs(["--dry-run"]).dryRun).toBe(true);
    expect(parseSweepArgs(["--loop-ms", "60000"]).loopMs).toBe(60000);
    expect(parseSweepArgs(["--retention-seconds", "3600"]).retentionSeconds).toBe(3600);
  });

  it("fails closed on unsafe or unknown flags", () => {
    expect(() => parseSweepArgs(["--loop-ms", "5"])).toThrow();
    expect(() => parseSweepArgs(["--retention-seconds", "-1"])).toThrow();
    expect(() => parseSweepArgs(["--retention-seconds", "99999999"])).toThrow();
    expect(() => parseSweepArgs(["--dry-run", "--loop-ms", "60000"])).toThrow();
    expect(() => parseSweepArgs(["--purge-everything"])).toThrow();
  });
});
