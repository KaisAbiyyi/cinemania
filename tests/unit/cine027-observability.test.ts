import { afterEach, describe, expect, it } from "vitest";
import { NextResponse } from "next/server";
import {
  getRoomObservabilitySnapshot,
  observeRoomOperation,
  resetRoomObservabilityForTests,
  setRoomObservabilityLogSinkForTests,
} from "@/lib/server/observability/roomMetrics";
import {
  CINE027_BUDGET_THRESHOLDS,
  evaluatePerformanceBudget,
} from "@/lib/server/observability/perfBudget";
import { resolveHeroBackdropUrl } from "@/feature/home/hero/HeroBackground";
import { resolveMiniCarouselPosterUrl } from "@/feature/home/hero/HeroMiniCarousel";

const ORIGINAL_OBS_ENV = process.env.CINEMATCH_ROOM_OBSERVABILITY;

afterEach(() => {
  resetRoomObservabilityForTests();
  if (ORIGINAL_OBS_ENV === undefined) {
    delete process.env.CINEMATCH_ROOM_OBSERVABILITY;
  } else {
    process.env.CINEMATCH_ROOM_OBSERVABILITY = ORIGINAL_OBS_ENV;
  }
});

describe("CINE-027 Room Latency & Concurrency Observability (non-PII)", () => {
  it("tracks latency, status classification, and peak in-flight concurrency", async () => {
    process.env.CINEMATCH_ROOM_OBSERVABILITY = "1";
    const lines: string[] = [];
    setRoomObservabilityLogSinkForTests((line) => lines.push(line));

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = observeRoomOperation(
      "vote",
      async (obs) => {
        obs.setRoomId("room-uuid-1111-2222-3333");
        await firstGate;
        return NextResponse.json({ ok: true }, { status: 200 });
      },
      { roomId: "room-uuid-1111-2222-3333" }
    );

    const p2 = observeRoomOperation("vote", async (obs) => {
      obs.setRoomId("room-uuid-4444-5555-6666");
      return NextResponse.json({ error: "BAD_REQUEST" }, { status: 400 });
    });

    const p3 = observeRoomOperation("start", async () => {
      return NextResponse.json({ error: "INTERNAL" }, { status: 500 });
    });

    await Promise.all([p2, p3]);
    expect(getRoomObservabilitySnapshot().inFlight).toBe(1);
    expect(getRoomObservabilitySnapshot().peakInFlight).toBe(3);

    releaseFirst();
    const res1 = await p1;
    expect(res1.status).toBe(200);

    const snap = getRoomObservabilitySnapshot();
    expect(snap.inFlight).toBe(0);
    expect(snap.peakInFlight).toBe(3);
    expect(snap.totalRequests).toBe(3);
    expect(snap.totalErrors).toBe(1);
    expect(snap.operations.vote.count).toBe(2);
    expect(snap.operations.vote.okCount).toBe(1);
    expect(snap.operations.vote.clientErrorCount).toBe(1);
    expect(snap.operations.vote.peakInFlight).toBe(2);
    expect(snap.operations.vote.p50Ms).not.toBeNull();
    expect(snap.operations.vote.p95Ms).not.toBeNull();
    expect(snap.operations.start.serverErrorCount).toBe(1);

    expect(lines.length).toBe(3);
    for (const line of lines) {
      expect(line.startsWith("[CINEMATCH_ROOM_OBS] ")).toBe(true);
      const parsed = JSON.parse(line.slice("[CINEMATCH_ROOM_OBS] ".length));
      expect(typeof parsed.op).toBe("string");
      expect(typeof parsed.status).toBe("number");
      expect(typeof parsed.ms).toBe("number");
      expect(typeof parsed.inFlight).toBe("number");
      expect(typeof parsed.peakInFlight).toBe("number");
    }
  });

  it("never leaks raw roomId, room code, displayName, cookie, token, IP, or error message in logs", async () => {
    process.env.CINEMATCH_ROOM_OBSERVABILITY = "1";
    const lines: string[] = [];
    setRoomObservabilityLogSinkForTests((line) => lines.push(line));

    const sentinels = {
      roomId: "123e4567-e89b-12d3-a456-426614174000",
      roomCode: "ZX9Q7K",
      displayName: "AliceSecretName",
      cookie: "cm_guest_cap=super-secret-capability-cookie",
      jwt: "eyJhbGciOiJIUzI1NiJ9.secretpayload.signature",
      ip: "203.0.113.99",
      errMessage: "Boom sensitive SQL detail for AliceSecretName",
    };

    await observeRoomOperation(
      "create",
      async (obs) => {
        obs.setRoomId(sentinels.roomId);
        return NextResponse.json(
          {
            room: {
              roomId: sentinels.roomId,
              code: sentinels.roomCode,
              participants: [{ displayName: sentinels.displayName }],
            },
            cookie: sentinels.cookie,
            jwt: sentinels.jwt,
            ip: sentinels.ip,
          },
          { status: 201 }
        );
      },
      { roomId: sentinels.roomId }
    );

    await expect(
      observeRoomOperation(
        "vote",
        async () => {
          throw new Error(sentinels.errMessage);
        },
        { roomId: sentinels.roomId }
      )
    ).rejects.toThrow(sentinels.errMessage);

    expect(lines.length).toBe(2);
    const joined = lines.join("\n");
    for (const secretValue of Object.values(sentinels)) {
      expect(joined).not.toContain(secretValue);
    }

    const firstParsed = JSON.parse(lines[0].slice("[CINEMATCH_ROOM_OBS] ".length));
    expect(firstParsed.r).toMatch(/^[0-9a-f]{8}$/);
    expect(Object.keys(firstParsed).sort()).toEqual([
      "inFlight",
      "ms",
      "op",
      "opInFlight",
      "opPeakInFlight",
      "outcome",
      "peakInFlight",
      "r",
      "status",
    ]);

    const secondParsed = JSON.parse(lines[1].slice("[CINEMATCH_ROOM_OBS] ".length));
    expect(secondParsed.outcome).toBe("exception");
    expect(secondParsed.status).toBe(500);
  });

  it("never breaks request handling if the log sink throws", async () => {
    process.env.CINEMATCH_ROOM_OBSERVABILITY = "1";
    setRoomObservabilityLogSinkForTests(() => {
      throw new Error("disk full");
    });

    const res = await observeRoomOperation("snapshot", async () =>
      NextResponse.json({ ok: true }, { status: 200 })
    );
    expect(res.status).toBe(200);
    expect(getRoomObservabilitySnapshot().operations.snapshot.okCount).toBe(1);
  });
});

describe("CINE-027 Fail-Closed Performance Budget Evaluator", () => {
  const validPassingInput = {
    routes: [
      { route: "/", lighthousePerformance: 96, lcpMs: 1450, cls: 0.012, inpMs: 42 },
      { route: "/cinematch/room", lighthousePerformance: 98, lcpMs: 920, cls: 0.0, inpMs: 28 },
    ],
    load: {
      rooms: 100,
      guestsPerRoom: 5,
      stateEventP95Ms: 880,
      errorRatePct: 0,
    },
  };

  it("passes when all route and 100x5 synthetic load metrics satisfy CINE-027 targets", () => {
    const result = evaluatePerformanceBudget(validPassingInput);
    expect(result.pass).toBe(true);
    expect(result.status).toBe("PASS");
    expect(result.violations).toEqual([]);
    expect(result.thresholds).toEqual(CINE027_BUDGET_THRESHOLDS);
    expect(result.checks.length).toBe(12);
  });

  it("fails when any route or load metric exceeds a threshold (including < 100 rooms or < 5 guests)", () => {
    const result = evaluatePerformanceBudget({
      routes: [
        { route: "/", lighthousePerformance: 89, lcpMs: 2600, cls: 0.15, inpMs: 250 },
      ],
      load: {
        rooms: 50,
        guestsPerRoom: 2,
        stateEventP95Ms: 2100,
        errorRatePct: 1.2,
      },
    });
    expect(result.pass).toBe(false);
    expect(result.status).toBe("FAIL");
    expect(result.violations.filter((v) => v.code === "THRESHOLD_EXCEEDED").length).toBe(8);
  });

  it("fails closed on null, missing fields, NaN, Infinity, negative, or stringified numbers", () => {
    expect(evaluatePerformanceBudget(null).pass).toBe(false);
    expect(evaluatePerformanceBudget({}).pass).toBe(false);
    expect(evaluatePerformanceBudget({ routes: [], load: validPassingInput.load }).pass).toBe(false);

    const poisonedNaN = evaluatePerformanceBudget({
      routes: [
        { route: "/", lighthousePerformance: Number.NaN, lcpMs: 1000, cls: 0, inpMs: 20 },
      ],
      load: validPassingInput.load,
    });
    expect(poisonedNaN.pass).toBe(false);
    expect(poisonedNaN.violations.some((v) => v.code === "INVALID_INPUT")).toBe(true);

    const poisonedNegative = evaluatePerformanceBudget({
      routes: [
        { route: "/", lighthousePerformance: 95, lcpMs: -1, cls: 0, inpMs: 20 },
      ],
      load: validPassingInput.load,
    });
    expect(poisonedNegative.pass).toBe(false);

    const poisonedString = evaluatePerformanceBudget({
      routes: [
        { route: "/", lighthousePerformance: "95", lcpMs: 1000, cls: 0, inpMs: 20 },
      ],
      load: validPassingInput.load,
    });
    expect(poisonedString.pass).toBe(false);

    const poisonedLoad = evaluatePerformanceBudget({
      routes: validPassingInput.routes,
      load: {
        rooms: 0,
        guestsPerRoom: 5,
        stateEventP95Ms: Number.POSITIVE_INFINITY,
        errorRatePct: -0.1,
      },
    });
    expect(poisonedLoad.pass).toBe(false);
    expect(poisonedLoad.violations.filter((v) => v.code === "INVALID_INPUT").length).toBeGreaterThanOrEqual(3);
  });
});

describe("CINE-027 Hero Media URL Null-Safety", () => {
  const base = "https://image.tmdb.org/t/p";

  it("falls back safely to /placeholder.jpg when backdrop_path/poster_path is null, undefined, or empty", () => {
    expect(resolveHeroBackdropUrl(undefined, base)).toBe("/placeholder.jpg");
    expect(resolveHeroBackdropUrl(null, base)).toBe("/placeholder.jpg");
    expect(resolveHeroBackdropUrl({ backdrop_path: null, poster_path: null }, base)).toBe("/placeholder.jpg");
    expect(resolveHeroBackdropUrl({ backdrop_path: "   ", poster_path: "" }, base)).toBe("/placeholder.jpg");
    expect(resolveHeroBackdropUrl({ backdrop_path: null, poster_path: "/fallback.jpg" }, base)).toBe(
      `${base}/w1280/fallback.jpg`
    );
    expect(resolveHeroBackdropUrl({ backdrop_path: "no-slash.jpg" }, base)).toBe(`${base}/w1280/no-slash.jpg`);
    expect(resolveHeroBackdropUrl({ backdrop_path: "/valid.jpg" }, base)).toBe(`${base}/w1280/valid.jpg`);

    expect(resolveMiniCarouselPosterUrl(undefined, base)).toBe("/placeholder.jpg");
    expect(resolveMiniCarouselPosterUrl(null, base)).toBe("/placeholder.jpg");
    expect(resolveMiniCarouselPosterUrl("", base)).toBe("/placeholder.jpg");
    expect(resolveMiniCarouselPosterUrl("  ", base)).toBe("/placeholder.jpg");
    expect(resolveMiniCarouselPosterUrl("poster.jpg", base)).toBe(`${base}/w185/poster.jpg`);
    expect(resolveMiniCarouselPosterUrl("/poster.jpg", base)).toBe(`${base}/w185/poster.jpg`);
  });
});
