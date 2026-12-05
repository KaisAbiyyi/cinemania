import { roomToken } from "@/lib/server/realtime/diagnostics";

export const ROOM_OBSERVABILITY_OPERATIONS = [
  "create",
  "join",
  "snapshot",
  "start",
  "vote",
  "filters",
  "leave",
  "presence",
  "retry",
  "deck",
  "events",
  "realtime_token",
] as const;

export type RoomObservabilityOperation = (typeof ROOM_OBSERVABILITY_OPERATIONS)[number];

export type RoomObservabilityOutcome = "ok" | "client_error" | "server_error" | "exception";

export interface RoomObservabilityRecord {
  op: RoomObservabilityOperation;
  status: number;
  outcome: RoomObservabilityOutcome;
  ms: number;
  inFlight: number;
  peakInFlight: number;
  opInFlight: number;
  opPeakInFlight: number;
  r?: string;
}

export interface RoomOperationStats {
  count: number;
  okCount: number;
  clientErrorCount: number;
  serverErrorCount: number;
  exceptionCount: number;
  inFlight: number;
  peakInFlight: number;
  sampleCount: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

export interface RoomObservabilitySnapshot {
  inFlight: number;
  peakInFlight: number;
  totalRequests: number;
  totalErrors: number;
  operations: Record<RoomObservabilityOperation, RoomOperationStats>;
}

export interface RoomObservationContext {
  /**
   * Attaches a non-reversible, per-process salted 8-hex room token (`r`) to the log record.
   * Raw room IDs, room codes, display names, cookies, tokens, and IPs are never recorded.
   */
  setRoomId(roomId: string | null | undefined): void;
}

const MAX_LATENCY_SAMPLES_PER_OP = 512;

interface InternalOpState {
  count: number;
  okCount: number;
  clientErrorCount: number;
  serverErrorCount: number;
  exceptionCount: number;
  inFlight: number;
  peakInFlight: number;
  samples: number[];
  nextSampleIndex: number;
  maxMs: number | null;
}

function createInitialOpState(): InternalOpState {
  return {
    count: 0,
    okCount: 0,
    clientErrorCount: 0,
    serverErrorCount: 0,
    exceptionCount: 0,
    inFlight: 0,
    peakInFlight: 0,
    samples: [],
    nextSampleIndex: 0,
    maxMs: null,
  };
}

function createInitialOpMap(): Record<RoomObservabilityOperation, InternalOpState> {
  return {
    create: createInitialOpState(),
    join: createInitialOpState(),
    snapshot: createInitialOpState(),
    start: createInitialOpState(),
    vote: createInitialOpState(),
    filters: createInitialOpState(),
    leave: createInitialOpState(),
    presence: createInitialOpState(),
    retry: createInitialOpState(),
    deck: createInitialOpState(),
    events: createInitialOpState(),
    realtime_token: createInitialOpState(),
  };
}

interface ObservabilityState {
  inFlight: number;
  peakInFlight: number;
  totalRequests: number;
  totalErrors: number;
  ops: Record<RoomObservabilityOperation, InternalOpState>;
}

const state: ObservabilityState = {
  inFlight: 0,
  peakInFlight: 0,
  totalRequests: 0,
  totalErrors: 0,
  ops: createInitialOpMap(),
};

let logSink: (line: string) => void = (line) => {
  console.info(line);
};

export function roomObservabilityLoggingEnabled(): boolean {
  const flag = process.env.CINEMATCH_ROOM_OBSERVABILITY;
  if (flag === "0" || flag === "false") {
    return false;
  }
  if (flag === "1" || flag === "true") {
    return true;
  }
  return process.env.NODE_ENV === "production";
}

function roundMs(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.round(ms * 100) / 100;
}

function classifyOutcome(status: number, threw: boolean): RoomObservabilityOutcome {
  if (threw) return "exception";
  if (status >= 500) return "server_error";
  if (status >= 400) return "client_error";
  return "ok";
}

function recordLatencySample(opState: InternalOpState, ms: number): void {
  if (opState.samples.length < MAX_LATENCY_SAMPLES_PER_OP) {
    opState.samples.push(ms);
  } else {
    opState.samples[opState.nextSampleIndex] = ms;
    opState.nextSampleIndex = (opState.nextSampleIndex + 1) % MAX_LATENCY_SAMPLES_PER_OP;
  }
  if (opState.maxMs === null || ms > opState.maxMs) {
    opState.maxMs = ms;
  }
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return roundMs(sorted[idx]);
}

function emitRecord(record: RoomObservabilityRecord): void {
  if (!roomObservabilityLoggingEnabled()) return;
  try {
    logSink(`[CINEMATCH_ROOM_OBS] ${JSON.stringify(record)}`);
  } catch {
    // Observability must never interrupt or fail a room request.
  }
}

/**
 * Wraps a room API handler to measure latency and in-flight concurrency, and emits a
 * strictly non-PII structured log line (`[CINEMATCH_ROOM_OBS]`).
 */
export async function observeRoomOperation<T extends Response>(
  op: RoomObservabilityOperation,
  work: (ctx: RoomObservationContext) => Promise<T>,
  options?: { roomId?: string }
): Promise<T> {
  const opState = state.ops[op];
  const startedAt = performance.now();

  state.inFlight += 1;
  if (state.inFlight > state.peakInFlight) {
    state.peakInFlight = state.inFlight;
  }
  opState.inFlight += 1;
  if (opState.inFlight > opState.peakInFlight) {
    opState.peakInFlight = opState.inFlight;
  }

  let hashedRoomToken: string | undefined =
    typeof options?.roomId === "string" && options.roomId.length > 0
      ? roomToken(options.roomId)
      : undefined;

  const ctx: RoomObservationContext = {
    setRoomId(roomId: string | null | undefined) {
      if (typeof roomId === "string" && roomId.length > 0) {
        hashedRoomToken = roomToken(roomId);
      }
    },
  };

  let status = 500;
  let threw = false;

  try {
    const response = await work(ctx);
    status = Number.isInteger(response.status) ? response.status : 200;
    return response;
  } catch (err) {
    threw = true;
    status = 500;
    throw err;
  } finally {
    const ms = roundMs(performance.now() - startedAt);
    const outcome = classifyOutcome(status, threw);

    state.inFlight = Math.max(0, state.inFlight - 1);
    opState.inFlight = Math.max(0, opState.inFlight - 1);

    state.totalRequests += 1;
    opState.count += 1;
    if (outcome === "ok") {
      opState.okCount += 1;
    } else if (outcome === "client_error") {
      opState.clientErrorCount += 1;
    } else if (outcome === "server_error") {
      opState.serverErrorCount += 1;
      state.totalErrors += 1;
    } else {
      opState.exceptionCount += 1;
      state.totalErrors += 1;
    }

    recordLatencySample(opState, ms);

    const record: RoomObservabilityRecord = {
      op,
      status,
      outcome,
      ms,
      inFlight: state.inFlight,
      peakInFlight: state.peakInFlight,
      opInFlight: opState.inFlight,
      opPeakInFlight: opState.peakInFlight,
      ...(hashedRoomToken ? { r: hashedRoomToken } : {}),
    };
    emitRecord(record);
  }
}

export function getRoomObservabilitySnapshot(): RoomObservabilitySnapshot {
  const operations = {} as Record<RoomObservabilityOperation, RoomOperationStats>;
  for (const op of ROOM_OBSERVABILITY_OPERATIONS) {
    const entry = state.ops[op];
    operations[op] = {
      count: entry.count,
      okCount: entry.okCount,
      clientErrorCount: entry.clientErrorCount,
      serverErrorCount: entry.serverErrorCount,
      exceptionCount: entry.exceptionCount,
      inFlight: entry.inFlight,
      peakInFlight: entry.peakInFlight,
      sampleCount: entry.samples.length,
      p50Ms: percentile(entry.samples, 50),
      p95Ms: percentile(entry.samples, 95),
      maxMs: entry.maxMs === null ? null : roundMs(entry.maxMs),
    };
  }
  return {
    inFlight: state.inFlight,
    peakInFlight: state.peakInFlight,
    totalRequests: state.totalRequests,
    totalErrors: state.totalErrors,
    operations,
  };
}

export function setRoomObservabilityLogSinkForTests(sink: ((line: string) => void) | null): void {
  logSink =
    sink ??
    ((line) => {
      console.info(line);
    });
}

export function resetRoomObservabilityForTests(): void {
  state.inFlight = 0;
  state.peakInFlight = 0;
  state.totalRequests = 0;
  state.totalErrors = 0;
  state.ops = createInitialOpMap();
  logSink = (line) => {
    console.info(line);
  };
}
