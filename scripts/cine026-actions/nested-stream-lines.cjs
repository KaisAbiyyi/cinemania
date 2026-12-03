"use strict";

// Pure helpers for the nested-process tap (CINE-026/063). No side effects: safe to require from the workflow and
// from tests. `sanitizeLine` is the only way a nested process's output can reach the workflow: it rebuilds a
// canonical diagnostic line from allowlisted fields, or returns null.

const TOKEN = /^[A-Za-z0-9_:.-]{1,64}$/;
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const FIELDS = {
  ATTEMPT: ["r", "v", "ms", "kind", "status", "category", "code", "phase", "startedAt"],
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
// class (from a fixed list), an error code token, and up to three stack frames reduced to a repository file name and a
// line number. The message, the paths and the frames of dependencies are dropped. A frame is only recognised as a
// stack line, never copied; the enumerations and integers are what is stored.
const ERROR_NAMES = Object.freeze(["AssertionError", "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError",
  "TimeoutError", "AbortError", "other"]);
const CODE_TOKEN = /^[A-Za-z][A-Za-z0-9_]{1,40}$/;
const FILE_TOKEN = /^[A-Za-z0-9_.-]{1,64}\.(?:cjs|mjs|js|ts)$/;
const FAILURE_HEADER = /^Two-instance qualification failed: ([A-Za-z]{1,40})(?: \[([A-Za-z][A-Za-z0-9_]{1,40})\])?:/;
// The last frame of an error that carries extra properties is followed by " {" in Node's inspection output.
const STACK_FRAME = /^\s+at (?:async )?(?:.+ \()?([^()\s]+):(\d{1,7}):\d{1,7}\)?(?: \{)?$/;
// Only frames inside the candidate checkout's tests/ and scripts/ directories are kept (the hosted job runs the
// pinned candidate from ./candidate). Frames of dependencies, Node internals or anything else are dropped.
const REPO_FRAME = /[\\/]candidate[\\/](?:tests|scripts)[\\/]/;
const MAX_SITE_FRAMES = 3;
const MAX_SITE_SCAN = 60;

function createFailureSiteReader() {
  let header = null;
  let scanned = 0;
  let done = false;
  const frames = [];
  function build() {
    done = true;
    const site = { name: header.name, code: header.code };
    for (let i = 0; i < MAX_SITE_FRAMES; i++) {
      site["f" + (i + 1)] = frames[i]?.file ?? null;
      site["l" + (i + 1)] = frames[i]?.line ?? null;
    }
    return site;
  }
  return {
    // Returns the site once it is complete (three frames or the scan limit), else null. A line before the header is
    // never kept.
    read(line) {
      if (done || typeof line !== "string" || line.length > 1_024) return null;
      if (!header) {
        const match = FAILURE_HEADER.exec(line);
        if (match) {
          header = { name: ERROR_NAMES.includes(match[1]) ? match[1] : "other", code: match[2] ?? null };
        }
        return null;
      }
      if (++scanned > MAX_SITE_SCAN) return build();
      const frame = STACK_FRAME.exec(line);
      if (!frame || !REPO_FRAME.test(frame[1])) return null;
      const file = frame[1].split(/[\\/]/).pop();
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

function pick(record, names) {
  const out = {};
  for (const name of names) {
    const value = record[name];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) out[name] = value;
    else if (typeof value === "string" && (name === "startedAt" ? STAMP.test(value) : TOKEN.test(value))) out[name] = value;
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

module.exports = { kindOf, sanitizeLine, createFailureSiteReader, ERROR_NAMES, CODE_TOKEN, FILE_TOKEN };
