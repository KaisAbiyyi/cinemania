/**
 * Fail-closed performance budget evaluator for CINE-027.
 *
 * Every input field is strictly validated: missing, non-numeric, NaN, Infinity,
 * negative, or out-of-range measurements fail closed instead of coercing to pass.
 */

export interface PerformanceBudgetThresholds {
  minLighthousePerformance: number;
  maxLcpMs: number;
  maxCls: number;
  maxInpMs: number;
  minLoadRooms: number;
  minLoadGuestsPerRoom: number;
  maxStateEventP95Ms: number;
  maxErrorRatePct: number;
}

export const CINE027_BUDGET_THRESHOLDS: Readonly<PerformanceBudgetThresholds> = Object.freeze({
  minLighthousePerformance: 90,
  maxLcpMs: 2500,
  maxCls: 0.1,
  maxInpMs: 200,
  minLoadRooms: 100,
  minLoadGuestsPerRoom: 5,
  maxStateEventP95Ms: 2000,
  maxErrorRatePct: 1,
});

export interface RoutePerformanceMeasurement {
  route: string;
  lighthousePerformance: number;
  lcpMs: number;
  cls: number;
  inpMs: number;
}

export interface RoomLoadPerformanceMeasurement {
  rooms: number;
  guestsPerRoom: number;
  stateEventP95Ms: number;
  errorRatePct: number;
}

export interface PerformanceBudgetInput {
  routes: RoutePerformanceMeasurement[];
  load: RoomLoadPerformanceMeasurement;
}

export interface BudgetCheck {
  metric: string;
  actual: number | null;
  limit: string;
  pass: boolean;
  reason?: string;
}

export interface BudgetViolation {
  code: "INVALID_INPUT" | "THRESHOLD_EXCEEDED";
  metric: string;
  message: string;
}

export interface PerformanceBudgetEvaluation {
  pass: boolean;
  status: "PASS" | "FAIL";
  thresholds: PerformanceBudgetThresholds;
  checks: BudgetCheck[];
  violations: BudgetViolation[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isFiniteBoundedNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function resolveThresholds(
  overrides?: Partial<PerformanceBudgetThresholds>
): { thresholds: PerformanceBudgetThresholds; violations: BudgetViolation[] } {
  const merged: PerformanceBudgetThresholds = {
    minLighthousePerformance:
      overrides?.minLighthousePerformance ?? CINE027_BUDGET_THRESHOLDS.minLighthousePerformance,
    maxLcpMs: overrides?.maxLcpMs ?? CINE027_BUDGET_THRESHOLDS.maxLcpMs,
    maxCls: overrides?.maxCls ?? CINE027_BUDGET_THRESHOLDS.maxCls,
    maxInpMs: overrides?.maxInpMs ?? CINE027_BUDGET_THRESHOLDS.maxInpMs,
    minLoadRooms: overrides?.minLoadRooms ?? CINE027_BUDGET_THRESHOLDS.minLoadRooms,
    minLoadGuestsPerRoom:
      overrides?.minLoadGuestsPerRoom ?? CINE027_BUDGET_THRESHOLDS.minLoadGuestsPerRoom,
    maxStateEventP95Ms:
      overrides?.maxStateEventP95Ms ?? CINE027_BUDGET_THRESHOLDS.maxStateEventP95Ms,
    maxErrorRatePct: overrides?.maxErrorRatePct ?? CINE027_BUDGET_THRESHOLDS.maxErrorRatePct,
  };

  const violations: BudgetViolation[] = [];
  if (!isFiniteBoundedNumber(merged.minLighthousePerformance, 0, 100)) {
    violations.push({
      code: "INVALID_INPUT",
      metric: "thresholds.minLighthousePerformance",
      message: "Threshold minLighthousePerformance must be a finite number between 0 and 100.",
    });
  }
  if (!isFiniteNonNegativeNumber(merged.maxLcpMs)) {
    violations.push({
      code: "INVALID_INPUT",
      metric: "thresholds.maxLcpMs",
      message: "Threshold maxLcpMs must be a finite non-negative number.",
    });
  }
  if (!isFiniteNonNegativeNumber(merged.maxCls)) {
    violations.push({
      code: "INVALID_INPUT",
      metric: "thresholds.maxCls",
      message: "Threshold maxCls must be a finite non-negative number.",
    });
  }
  if (!isFiniteNonNegativeNumber(merged.maxInpMs)) {
    violations.push({
      code: "INVALID_INPUT",
      metric: "thresholds.maxInpMs",
      message: "Threshold maxInpMs must be a finite non-negative number.",
    });
  }
  if (!isPositiveInteger(merged.minLoadRooms)) {
    violations.push({
      code: "INVALID_INPUT",
      metric: "thresholds.minLoadRooms",
      message: "Threshold minLoadRooms must be a positive integer.",
    });
  }
  if (!isPositiveInteger(merged.minLoadGuestsPerRoom)) {
    violations.push({
      code: "INVALID_INPUT",
      metric: "thresholds.minLoadGuestsPerRoom",
      message: "Threshold minLoadGuestsPerRoom must be a positive integer.",
    });
  }
  if (!isFiniteNonNegativeNumber(merged.maxStateEventP95Ms)) {
    violations.push({
      code: "INVALID_INPUT",
      metric: "thresholds.maxStateEventP95Ms",
      message: "Threshold maxStateEventP95Ms must be a finite non-negative number.",
    });
  }
  if (!isFiniteBoundedNumber(merged.maxErrorRatePct, 0, 100)) {
    violations.push({
      code: "INVALID_INPUT",
      metric: "thresholds.maxErrorRatePct",
      message: "Threshold maxErrorRatePct must be a finite number between 0 and 100.",
    });
  }

  return { thresholds: merged, violations };
}

export function evaluatePerformanceBudget(
  input: unknown,
  thresholdOverrides?: Partial<PerformanceBudgetThresholds>
): PerformanceBudgetEvaluation {
  const { thresholds, violations } = resolveThresholds(thresholdOverrides);
  const checks: BudgetCheck[] = [];

  if (!isPlainObject(input)) {
    violations.push({
      code: "INVALID_INPUT",
      metric: "input",
      message: "Performance budget input must be a non-null object.",
    });
    return { pass: false, status: "FAIL", thresholds, checks, violations };
  }

  const rawRoutes = input.routes;
  if (!Array.isArray(rawRoutes) || rawRoutes.length === 0) {
    violations.push({
      code: "INVALID_INPUT",
      metric: "routes",
      message: "Performance budget input requires a non-empty routes array.",
    });
  } else {
    rawRoutes.forEach((rawRoute, idx) => {
      const label =
        isPlainObject(rawRoute) && typeof rawRoute.route === "string" && rawRoute.route.trim().length > 0
          ? rawRoute.route.trim()
          : `routes[${idx}]`;

      if (!isPlainObject(rawRoute)) {
        violations.push({
          code: "INVALID_INPUT",
          metric: label,
          message: `Route entry at index ${idx} must be a non-null object.`,
        });
        return;
      }

      if (typeof rawRoute.route !== "string" || rawRoute.route.trim().length === 0) {
        violations.push({
          code: "INVALID_INPUT",
          metric: `${label}.route`,
          message: "Route name must be a non-empty string.",
        });
      }

      // Lighthouse Performance (>= minLighthousePerformance)
      const perf = rawRoute.lighthousePerformance;
      if (!isFiniteBoundedNumber(perf, 0, 100)) {
        checks.push({
          metric: `${label}.lighthousePerformance`,
          actual: null,
          limit: `>= ${thresholds.minLighthousePerformance}`,
          pass: false,
          reason: "Invalid or missing finite number in [0, 100]",
        });
        violations.push({
          code: "INVALID_INPUT",
          metric: `${label}.lighthousePerformance`,
          message: `Invalid lighthousePerformance for ${label}.`,
        });
      } else {
        const pass = perf >= thresholds.minLighthousePerformance;
        checks.push({
          metric: `${label}.lighthousePerformance`,
          actual: perf,
          limit: `>= ${thresholds.minLighthousePerformance}`,
          pass,
        });
        if (!pass) {
          violations.push({
            code: "THRESHOLD_EXCEEDED",
            metric: `${label}.lighthousePerformance`,
            message: `${label} Lighthouse Performance ${perf} < ${thresholds.minLighthousePerformance}.`,
          });
        }
      }

      // LCP (<= maxLcpMs)
      const lcp = rawRoute.lcpMs;
      if (!isFiniteNonNegativeNumber(lcp)) {
        checks.push({
          metric: `${label}.lcpMs`,
          actual: null,
          limit: `<= ${thresholds.maxLcpMs}`,
          pass: false,
          reason: "Invalid or missing non-negative finite number",
        });
        violations.push({
          code: "INVALID_INPUT",
          metric: `${label}.lcpMs`,
          message: `Invalid lcpMs for ${label}.`,
        });
      } else {
        const pass = lcp <= thresholds.maxLcpMs;
        checks.push({
          metric: `${label}.lcpMs`,
          actual: lcp,
          limit: `<= ${thresholds.maxLcpMs}`,
          pass,
        });
        if (!pass) {
          violations.push({
            code: "THRESHOLD_EXCEEDED",
            metric: `${label}.lcpMs`,
            message: `${label} LCP ${lcp}ms > ${thresholds.maxLcpMs}ms.`,
          });
        }
      }

      // CLS (<= maxCls)
      const cls = rawRoute.cls;
      if (!isFiniteNonNegativeNumber(cls)) {
        checks.push({
          metric: `${label}.cls`,
          actual: null,
          limit: `<= ${thresholds.maxCls}`,
          pass: false,
          reason: "Invalid or missing non-negative finite number",
        });
        violations.push({
          code: "INVALID_INPUT",
          metric: `${label}.cls`,
          message: `Invalid cls for ${label}.`,
        });
      } else {
        const pass = cls <= thresholds.maxCls;
        checks.push({
          metric: `${label}.cls`,
          actual: cls,
          limit: `<= ${thresholds.maxCls}`,
          pass,
        });
        if (!pass) {
          violations.push({
            code: "THRESHOLD_EXCEEDED",
            metric: `${label}.cls`,
            message: `${label} CLS ${cls} > ${thresholds.maxCls}.`,
          });
        }
      }

      // INP (<= maxInpMs)
      const inp = rawRoute.inpMs;
      if (!isFiniteNonNegativeNumber(inp)) {
        checks.push({
          metric: `${label}.inpMs`,
          actual: null,
          limit: `<= ${thresholds.maxInpMs}`,
          pass: false,
          reason: "Invalid or missing non-negative finite number",
        });
        violations.push({
          code: "INVALID_INPUT",
          metric: `${label}.inpMs`,
          message: `Invalid inpMs for ${label}.`,
        });
      } else {
        const pass = inp <= thresholds.maxInpMs;
        checks.push({
          metric: `${label}.inpMs`,
          actual: inp,
          limit: `<= ${thresholds.maxInpMs}`,
          pass,
        });
        if (!pass) {
          violations.push({
            code: "THRESHOLD_EXCEEDED",
            metric: `${label}.inpMs`,
            message: `${label} INP ${inp}ms > ${thresholds.maxInpMs}ms.`,
          });
        }
      }
    });
  }

  // Room synthetic load checks
  const rawLoad = input.load;
  if (!isPlainObject(rawLoad)) {
    violations.push({
      code: "INVALID_INPUT",
      metric: "load",
      message: "Performance budget input requires a non-null load object.",
    });
  } else {
    if (!isPositiveInteger(rawLoad.rooms)) {
      checks.push({
        metric: "load.rooms",
        actual: null,
        limit: `>= ${thresholds.minLoadRooms}`,
        pass: false,
        reason: "Invalid or missing positive integer",
      });
      violations.push({
        code: "INVALID_INPUT",
        metric: "load.rooms",
        message: "load.rooms must be a positive integer.",
      });
    } else {
      const pass = rawLoad.rooms >= thresholds.minLoadRooms;
      checks.push({
        metric: "load.rooms",
        actual: rawLoad.rooms,
        limit: `>= ${thresholds.minLoadRooms}`,
        pass,
      });
      if (!pass) {
        violations.push({
          code: "THRESHOLD_EXCEEDED",
          metric: "load.rooms",
          message: `Synthetic load rooms ${rawLoad.rooms} < ${thresholds.minLoadRooms}.`,
        });
      }
    }

    if (!isPositiveInteger(rawLoad.guestsPerRoom)) {
      checks.push({
        metric: "load.guestsPerRoom",
        actual: null,
        limit: `>= ${thresholds.minLoadGuestsPerRoom}`,
        pass: false,
        reason: "Invalid or missing positive integer",
      });
      violations.push({
        code: "INVALID_INPUT",
        metric: "load.guestsPerRoom",
        message: "load.guestsPerRoom must be a positive integer.",
      });
    } else {
      const pass = rawLoad.guestsPerRoom >= thresholds.minLoadGuestsPerRoom;
      checks.push({
        metric: "load.guestsPerRoom",
        actual: rawLoad.guestsPerRoom,
        limit: `>= ${thresholds.minLoadGuestsPerRoom}`,
        pass,
      });
      if (!pass) {
        violations.push({
          code: "THRESHOLD_EXCEEDED",
          metric: "load.guestsPerRoom",
          message: `Synthetic load guestsPerRoom ${rawLoad.guestsPerRoom} < ${thresholds.minLoadGuestsPerRoom}.`,
        });
      }
    }

    const p95 = rawLoad.stateEventP95Ms;
    if (!isFiniteNonNegativeNumber(p95)) {
      checks.push({
        metric: "load.stateEventP95Ms",
        actual: null,
        limit: `<= ${thresholds.maxStateEventP95Ms}`,
        pass: false,
        reason: "Invalid or missing non-negative finite number",
      });
      violations.push({
        code: "INVALID_INPUT",
        metric: "load.stateEventP95Ms",
        message: "Invalid load.stateEventP95Ms.",
      });
    } else {
      const pass = p95 <= thresholds.maxStateEventP95Ms;
      checks.push({
        metric: "load.stateEventP95Ms",
        actual: p95,
        limit: `<= ${thresholds.maxStateEventP95Ms}`,
        pass,
      });
      if (!pass) {
        violations.push({
          code: "THRESHOLD_EXCEEDED",
          metric: "load.stateEventP95Ms",
          message: `Room state-event p95 ${p95}ms > ${thresholds.maxStateEventP95Ms}ms.`,
        });
      }
    }

    const errorRate = rawLoad.errorRatePct;
    if (!isFiniteBoundedNumber(errorRate, 0, 100)) {
      checks.push({
        metric: "load.errorRatePct",
        actual: null,
        limit: `<= ${thresholds.maxErrorRatePct}`,
        pass: false,
        reason: "Invalid or missing finite number in [0, 100]",
      });
      violations.push({
        code: "INVALID_INPUT",
        metric: "load.errorRatePct",
        message: "Invalid load.errorRatePct.",
      });
    } else {
      const pass = errorRate <= thresholds.maxErrorRatePct;
      checks.push({
        metric: "load.errorRatePct",
        actual: errorRate,
        limit: `<= ${thresholds.maxErrorRatePct}`,
        pass,
      });
      if (!pass) {
        violations.push({
          code: "THRESHOLD_EXCEEDED",
          metric: "load.errorRatePct",
          message: `Room synthetic error rate ${errorRate}% > ${thresholds.maxErrorRatePct}%.`,
        });
      }
    }
  }

  const pass = violations.length === 0 && checks.length > 0 && checks.every((c) => c.pass);
  return {
    pass,
    status: pass ? "PASS" : "FAIL",
    thresholds,
    checks,
    violations,
  };
}
