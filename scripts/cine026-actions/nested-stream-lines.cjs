"use strict";

// Pure helpers for the nested-process tap (CINE-026/063). No side effects: safe to require from the workflow and
// from tests. `sanitizeLine` is the only way a nested process's output can reach the workflow: it rebuilds a
// canonical diagnostic line from allowlisted fields, or returns null.

const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const ROOM_HEX = /^[0-9a-f]{8}$/;
const CODE_FIELD = /^[A-Z][A-Z0-9_]{1,63}$/;
const MAX_DURATION_MS = 24 * 3_600_000;
const MAX_VERSION = 10_000_000;
const MAX_ATTEMPT = 1_000_000;
const FIELDS = {
  // Every ATTEMPT and OUTBOX field is validated fail-closed for type, allowlist, and sane bounds right here in the
  // sanitizer (GH-101 N2) instead of relying on the downstream aggregator to drop malformed values.
  ATTEMPT: ["r", "v", "ms", "kind", "status", "category", "code", "phase", "startedAt", "conn", "connAgeMs", "sinceLastUseMs", "try"],
  OUTBOX: ["r", "v", "attempt", "outcome"],
};
const RECORD_LINE = /\[CINEMATCH_REALTIME_(ATTEMPT|OUTBOX)\] (\{[^\n]*\})\s*$/;
const FAILURE_LINE = /\[CINEMATCH_REALTIME_ATTEMPT_FAILURE\] (transport|status)\b/;
const CONNECTION_LINE = /\[CINEMATCH_DB_CONNECTION_ERROR\]\s*(\{[^\n]*\})?/;

// The authority-commit fault helper the pinned Gate B writes and runs. It is matched by its exact file name: a bare
// /fault/i also matches "de-fault" in the arguments of the browser that Playwright launches (for example
// --disable-default-apps), which then counted as a third fault generation.
const FAULT_HELPER = /cine018-commit-fault\.ts/;

function kindOf(command, args) {
  const text = [command, ...(Array.isArray(args) ? args : [])].map(String).join(" ");
  if (/\bnext\b.*\bdev\b|\bnext(?:\.js)?\b.* start\b/.test(text) || /dist[\\/]bin[\\/]next\b/.test(text)) return "app";
  if (text.includes("scripts/realtime-worker.ts")) return "worker";
  if (FAULT_HELPER.test(text)) return "fault";
  return "other";
}

// Where the Gate B script stopped, as enumerations and integers only. The script prints its failure as
// "Two-instance qualification failed: <error>" followed by the stack. Nothing of that text is kept except the error
// class (from a fixed list), an error code token, and up to three stack frames reduced to a file name and a line
// number. The message, the paths and the frames of dependencies are dropped. A frame is only recognised as a stack
// line, never copied. What is stored is an enumeration (the class), a token that must match CODE_TOKEN or FILE_TOKEN
// (the code and the file name, at most 64 characters of [A-Za-z0-9_.-] for a file) and an integer. A file name is
// therefore not free text, but it is not an allowlist of names either: it is whatever the pinned candidate's own
// tests/ and scripts/ directories contain.
const ERROR_NAMES = Object.freeze(["AssertionError", "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError",
  "TimeoutError", "AbortError", "other"]);
const CODE_SOURCE = "[A-Za-z][A-Za-z0-9_]{1,40}";
const CODE_TOKEN = new RegExp("^" + CODE_SOURCE + "$");
const FILE_TOKEN = /^[A-Za-z0-9_.-]{1,64}\.(?:cjs|mjs|js|ts)$/;
// "Error", "Error: message", "Http2Error [ERR_X]: message" and "AggregateError [ECONNREFUSED]" all name a class. The
// class is looked up in ERROR_NAMES and falls back to "other", so its spelling only has to be a plausible identifier.
// A wait for a broadcast hint that did not arrive prints "Timed out waiting for WS version N; saw [a,b,c]". Only the
// integers of that sentence are kept: the version waited for, and the count and highest of the versions received. The
// words, and any other text of the message, are never copied.
const WS_WAIT = /Timed out waiting for WS version (\d{1,7}); saw \[([0-9,]{0,900})\]/;
const FAILURE_HEADER = new RegExp(String.raw`^Two-instance qualification failed: ([A-Za-z][A-Za-z0-9_$]{0,39})(?: \[(${CODE_SOURCE})\])?(?::|$)`);
// The last frame of an error that carries extra properties is followed by " {" in Node's inspection output. A path
// that contains a space or a parenthesis is not recognised (the frame is dropped); the hosted runner has none.
const FRAME_LINE = /^\s+at /;
const STACK_FRAME = /^\s+at (?:async )?(?:.+ \()?([^()\s]+):(\d{1,7}):\d{1,7}\)?(?: \{)?$/;
// Only frames inside the candidate checkout's tests/ and scripts/ directories are kept (the hosted job runs the
// pinned candidate from ./candidate). The directory must be a whole path segment, and a path that passes through
// node_modules is refused even when it contains such a directory further down. Frames of dependencies and Node
// internals are dropped.
const REPO_FRAME = /(?:^|[\\/])candidate[\\/](?:tests|scripts)[\\/]/;
const DEPENDENCY_PATH = /[\\/]node_modules[\\/]/;
// tsx may append a loader query to a module URL ("file.ts?tsx-namespace=1"). It is not part of the file name.
const LOADER_QUERY = /\?[A-Za-z0-9_.=&-]{1,64}$/;
const MAX_SITE_FRAMES = 3;
// Bounds on how far past the header the reader looks. Stack lines are counted on their own: a long assertion diff
// printed between the header and the stack must not use up the allowance meant for the stack.
const MAX_SITE_STACK_LINES = 60;
const MAX_SITE_HEADER_LINES = 4_096;

function createFailureSiteReader() {
  let header = null;
  let wait = null;
  let sinceHeader = 0;
  let stackLines = 0;
  let done = false;
  const frames = [];
  function build() {
    done = true;
    const site = { name: header.name, code: header.code };
    for (let i = 0; i < MAX_SITE_FRAMES; i++) {
      site["f" + (i + 1)] = frames[i]?.file ?? null;
      site["l" + (i + 1)] = frames[i]?.line ?? null;
    }
    site.want = wait?.want ?? null;
    site.seenMax = wait?.seenMax ?? null;
    site.seenCount = wait?.seenCount ?? null;
    return site;
  }
  return {
    // Returns the site once it is complete (three frames, the end of the error's own stack or a scan limit), else
    // null. A line before the header is never kept. The stack of the error ends at the first line that is not a
    // frame, so the frames of a "[cause]" or "[errors]" that follows are not mixed into the site.
    read(line) {
      if (done || typeof line !== "string" || line.length > 1_024) return null;
      if (!header) {
        const match = FAILURE_HEADER.exec(line);
        if (match) {
          header = { name: ERROR_NAMES.includes(match[1]) ? match[1] : "other", code: match[2] ?? null };
          const waited = WS_WAIT.exec(line);
          if (waited) {
            const seen = waited[2].split(",").filter(Boolean).map(Number);
            wait = { want: Number(waited[1]), seenCount: seen.length, seenMax: seen.length ? Math.max(...seen) : null };
          }
        }
        return null;
      }
      if (!FRAME_LINE.test(line)) {
        if (stackLines > 0) return build();
        return ++sinceHeader > MAX_SITE_HEADER_LINES ? build() : null;
      }
      if (++stackLines > MAX_SITE_STACK_LINES) return build();
      const frame = STACK_FRAME.exec(line);
      if (!frame || !REPO_FRAME.test(frame[1]) || DEPENDENCY_PATH.test(frame[1])) return null;
      const file = frame[1].replace(LOADER_QUERY, "").split(/[\\/]/).pop();
      const number = Number(frame[2]);
      if (!FILE_TOKEN.test(file) || !Number.isSafeInteger(number) || number < 1) return null;
      frames.push({ file, line: number });
      return frames.length >= MAX_SITE_FRAMES ? build() : null;
    },
    // At the end of the process: whatever was collected, or null when no failure header was seen.
    flush() {
      return header && !done ? build() : null;
    },
  };
}

// Per-field fail-closed validators (GH-101 N2): every field accepts only its exact type, enumeration or bounded integer
// range, so numbers never leak into string enumerations (e.g. conn: 5) and out-of-range integers (e.g. try: 999 or
// unbounded connAgeMs/sinceLastUseMs) are dropped at the sanitizer boundary.
const CONNECTION_REUSE = new Set(["new", "reused", "unobserved"]);
const ATTEMPT_KINDS = new Set(["http", "transport"]);
const TRANSPORT_CATEGORIES = new Set([
  "client_deadline", "client_abort", "dns_failure", "connect_timeout", "connect_unreachable",
  "connection_reset", "connection_closed", "response_timeout", "tls_failure", "unexpected_redirect",
  "unknown_fetch_failure",
]);
const TRANSPORT_PHASES = new Set([
  "connecting_or_queued", "request_head_written", "request_written_awaiting_response", "unobserved",
]);
const OUTBOX_OUTCOMES = new Set(["marked", "retry_scheduled", "deferred", "permanent_rejection"]);
const intRange = (min, max) => value => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const inSet = set => value => typeof value === "string" && set.has(value);
const FIELD_VALIDATORS = Object.freeze({
  r: value => typeof value === "string" && ROOM_HEX.test(value),
  v: intRange(0, MAX_VERSION),
  ms: intRange(0, MAX_DURATION_MS),
  kind: inSet(ATTEMPT_KINDS),
  status: intRange(100, 599),
  category: inSet(TRANSPORT_CATEGORIES),
  code: value => typeof value === "string" && CODE_FIELD.test(value),
  phase: inSet(TRANSPORT_PHASES),
  startedAt: value => typeof value === "string" && STAMP.test(value),
  conn: inSet(CONNECTION_REUSE),
  connAgeMs: intRange(0, MAX_DURATION_MS),
  sinceLastUseMs: intRange(0, MAX_DURATION_MS),
  try: value => value === 1 || value === 2,
  attempt: intRange(0, MAX_ATTEMPT),
  outcome: inSet(OUTBOX_OUTCOMES),
});

function pick(record, names) {
  const out = {};
  for (const name of names) {
    const value = record[name];
    const valid = FIELD_VALIDATORS[name];
    if (valid && valid(value)) out[name] = value;
  }
  return out;
}

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// Rebuilds a canonical diagnostic line from allowlisted fields, or returns null when the line is not one of the
// candidate's diagnostics. Nothing from the input is copied except those validated fields.
function sanitizeLine(line) {
  const failure = FAILURE_LINE.exec(line);
  if (failure) return "[CINEMATCH_REALTIME_ATTEMPT_FAILURE] " + failure[1];
  const record = RECORD_LINE.exec(line);
  if (record) {
    const parsed = parseObject(record[2]);
    if (!parsed || typeof parsed.r !== "string" || !/^[0-9a-f]{8}$/.test(parsed.r)) return null;
    return "[CINEMATCH_REALTIME_" + record[1] + "] " + JSON.stringify(pick(parsed, FIELDS[record[1]]));
  }
  if (line.includes("[CINEMATCH_DB_CAPACITY]")) return "[CINEMATCH_DB_CAPACITY]";
  const connection = CONNECTION_LINE.exec(line);
  if (connection) {
    const parsed = connection[1] ? parseObject(connection[1]) : null;
    const out = {};
    if (typeof parsed?.code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(parsed.code)) out.code = parsed.code;
    if (typeof parsed?.phase === "string" && /^[a-z_]{1,24}$/.test(parsed.phase)) out.phase = parsed.phase;
    return "[CINEMATCH_DB_CONNECTION_ERROR] " + JSON.stringify(out);
  }
  if (line.includes('"category":"outbox_lock_timeout"')) {
    return 'Room notification dispatch failed; retry remains pending. {"category":"outbox_lock_timeout"}';
  }
  if (/uncaughtException:.*ECONNRESET/.test(line)) return "uncaughtException: ECONNRESET";
  return null;
}

module.exports = { kindOf, sanitizeLine, createFailureSiteReader, ERROR_NAMES, CODE_TOKEN, FILE_TOKEN, MAX_DURATION_MS };
