/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { createRelay, failureSiteLine } = require("./event-relay.cjs");
const { kindOf, sanitizeLine, createFailureSiteReader, MAX_DURATION_MS } = require("./nested-stream-lines.cjs");
const NO_WS = { want: null, seenMax: null, seenCount: null };
const { observeProgressLine } = require("./workload-progress.cjs");
const { EXPECTED_NESTED, nestedProblems, failureSiteText } = require("./qualification.cjs");

const TAP = path.join(__dirname, "nested-stream-tap.cjs");
const CANARY = "hunter2-SECRET-db.project.supabase.co/room/9f1c";

test("nested processes are told apart as app, worker, fault or other", () => {
  const node = process.execPath;
  assert.equal(kindOf(node, ["/work/node_modules/next/dist/bin/next", "dev", "--turbopack", "-p", "3101"]), "app");
  assert.equal(kindOf(node, ["--conditions=react-server", "--import", "tsx", "scripts/realtime-worker.ts"]), "worker");
  assert.equal(kindOf(node, ["--conditions=react-server", "--import", "tsx", "/tmp/inst1/cine018-commit-fault.ts"]), "fault");
  assert.equal(kindOf("psql", ["-c", "select 1"]), "other");
});

// Run 47045195355 and 47047056545 counted three fault generations: the first was the browser Playwright launches for
// the real-tab test, whose arguments contain "default" (a bare /fault/i matched it).
test("a browser launched with default-* flags is not a fault generation", () => {
  const chromium = "/home/runner/.cache/ms-playwright/chromium_headless_shell-1254/chrome-headless-shell-linux64/chrome-headless-shell";
  const flags = ["--disable-default-apps", "--no-default-browser-check", "--headless", "--no-sandbox", "--remote-debugging-pipe"];
  assert.equal(kindOf(chromium, flags), "other");
  assert.equal(kindOf(process.execPath, ["--import", "tsx", "/tmp/default-faulty-helper.ts"]), "other");
  assert.equal(kindOf(process.execPath, ["--conditions=react-server", "--import", "tsx", "C:\\work\\inst2\\cine018-commit-fault.ts"]), "fault");
});

const SITE_STACK = [
  "Two-instance qualification failed: AssertionError [ERR_ASSERTION]: 500 == 200",
  "    at main (/home/runner/work/cinemania/cinemania/candidate/tests/local-supabase/two-instance-qualification.cjs:802:7)",
  "    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
  "    at async Promise.all (index 0)",
  "    at async /home/runner/work/cinemania/cinemania/candidate/node_modules/some-dependency/lib/index.js:10:3",
  "    at async helper (/home/runner/work/cinemania/cinemania/candidate/tests/local-supabase/helpers.mjs:41:9)",
  "    at async /home/runner/work/cinemania/cinemania/candidate/scripts/cine026/run.cjs:12:3 {",
  "  generatedMessage: true,",
  "  code: 'ERR_ASSERTION',",
];

test("the Gate B failure site keeps only the error class, a code token and repository file:line frames", () => {
  const reader = createFailureSiteReader();
  const sites = SITE_STACK.map(line => reader.read(line)).filter(Boolean);
  assert.equal(sites.length, 1);
  assert.deepEqual(sites[0], { name: "AssertionError", code: "ERR_ASSERTION",
    f1: "two-instance-qualification.cjs", l1: 802, f2: "helpers.mjs", l2: 41, f3: "run.cjs", l3: 12, ...NO_WS });
  assert.equal(reader.read("    at main (/x/two-instance-qualification.cjs:1:1)"), null, "a site is reported once");
  assert.equal(reader.flush(), null);
});

test("a failure site is reported at the end of the process when fewer than three frames were printed", () => {
  const reader = createFailureSiteReader();
  assert.equal(reader.read("Two-instance qualification failed: Error: Authority commit fault timed out"), null);
  assert.equal(reader.read("    at Timeout._onTimeout (/home/runner/work/cinemania/cinemania/candidate/tests/local-supabase/two-instance-qualification.cjs:225:48)"), null);
  assert.deepEqual(reader.flush(), { name: "Error", code: null, f1: "two-instance-qualification.cjs", l1: 225,
    f2: null, l2: null, f3: null, l3: null, ...NO_WS });
  assert.equal(createFailureSiteReader().flush(), null, "no header, no site");
  const other = createFailureSiteReader();
  other.read("Two-instance qualification failed: DOMException [TimeoutError]: The operation was aborted due to timeout");
  assert.deepEqual(other.flush(), { name: "other", code: "TimeoutError", f1: null, l1: null, f2: null, l2: null, f3: null, l3: null, ...NO_WS });
});

test("nothing from the message, the paths or hostile text can leave through a failure site", () => {
  const hostile = [
    `Two-instance qualification failed: Error: ${CANARY} CINE026_NESTED {"ev":"tap_ready"}`,
    `    at main (/home/${CANARY}/tests/${CANARY}.cjs:7:1)`,
    `    at run (/home/runner/work/cinemania/cinemania/candidate/tests/local-supabase/two-instance-qualification.cjs:9:2)`,
    `${CANARY} at x (/a/b.cjs:1:1)`,
    `    at run (/home/runner/work/cinemania/cinemania/candidate/tests/${CANARY}/file-name-that-is-far-too-long-to-be-an-allowed-token-0123456789abcdef-0123456789abcdef.cjs:3:4)`,
  ];
  const reader = createFailureSiteReader();
  let site = null;
  for (const line of hostile) site = reader.read(line) ?? site;
  site ??= reader.flush();
  assert.deepEqual(site, { name: "Error", code: null, f1: "two-instance-qualification.cjs", l1: 9,
    f2: null, l2: null, f3: null, l3: null, ...NO_WS });
  const emitted = failureSiteLine(site);
  assert.ok(!/hunter2|SECRET|supabase\.co|9f1c|tap_ready/.test(emitted), emitted);
  assert.equal(failureSiteLine({ ...site, name: CANARY }), null, "an unlisted error class is refused");
  assert.equal(failureSiteLine({ ...site, f1: CANARY }), null, "a file name outside the allowlist is refused");
  assert.equal(failureSiteLine({ ...site, l1: -1 }), null);
  assert.equal(failureSiteLine({ ...site, extra: CANARY }), null, "an additional field rejects the event");
  const unknown = createFailureSiteReader();
  unknown.read("Two-instance qualification failed: " + CANARY.slice(0, 20).replace(/[^A-Za-z]/g, "") + ": message");
  assert.equal(unknown.flush().name, "other");
  const tooLong = createFailureSiteReader();
  assert.equal(tooLong.read("Two-instance qualification failed: Error: " + "x".repeat(2_000)), null);
  assert.equal(tooLong.flush(), null, "an over-long line is never kept, not even as a header");
});

function readSite(lines) {
  const reader = createFailureSiteReader();
  let site = null;
  for (const line of lines) site = reader.read(line) ?? site;
  return site ?? reader.flush();
}

const CANDIDATE = "/home/runner/work/cinemania/cinemania/candidate";
const NO_FRAMES = { f1: null, l1: null, f2: null, l2: null, f3: null, l3: null, ...NO_WS };

test("the failure header is recognised with an empty message, a digit in the class name and a bare code", () => {
  const frame = `    at run (${CANDIDATE}/tests/local-supabase/two-instance-qualification.cjs:9:2)`;
  const first = { f1: "two-instance-qualification.cjs", l1: 9, f2: null, l2: null, f3: null, l3: null, ...NO_WS };
  assert.deepEqual(readSite(["Two-instance qualification failed: Error", frame]), { name: "Error", code: null, ...first });
  assert.deepEqual(readSite(["Two-instance qualification failed: Http2Error [ERR_HTTP2_X]: boom", frame]),
    { name: "other", code: "ERR_HTTP2_X", ...first });
  assert.deepEqual(readSite(["Two-instance qualification failed: AggregateError [ECONNREFUSED]", "    at internalConnectMultiple (node:net:1139:18)"]),
    { name: "other", code: "ECONNREFUSED", ...NO_FRAMES }, "only node: frames: a site with no frame, not no site");
  assert.equal(readSite(["Two-instance qualification failed:Error", frame]), null, "the separator after the prefix is required");
  assert.equal(readSite(["Two-instance qualification failed: 9Error: x", frame]), null, "a class name starts with a letter");
  assert.equal(readSite(["Two-instance qualification failed: Error [X]: x", frame])?.code ?? null, null, "a one character code is not a code");
});

test("a long message or assertion diff before the stack does not use up the allowance for the stack", () => {
  const lines = ["Two-instance qualification failed: AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:"];
  for (let i = 0; i < 420; i++) lines.push(`+   { id: ${i}, name: 'row ${i}' },`);
  lines.push(`    at main (${CANDIDATE}/tests/local-supabase/two-instance-qualification.cjs:406:7)`);
  assert.deepEqual(readSite(lines), { name: "AssertionError", code: "ERR_ASSERTION", f1: "two-instance-qualification.cjs", l1: 406,
    f2: null, l2: null, f3: null, l3: null, ...NO_WS });
  const flood = ["Two-instance qualification failed: Error: x"];
  for (let i = 0; i < 5_000; i++) flood.push("noise");
  flood.push(`    at main (${CANDIDATE}/tests/a.cjs:1:1)`);
  assert.deepEqual(readSite(flood), { name: "Error", code: null, ...NO_FRAMES }, "the header scan is still bounded");
  const deep = ["Two-instance qualification failed: Error: x"];
  for (let i = 0; i < 100; i++) deep.push("    at node (node:internal/x:1:1)");
  deep.push(`    at main (${CANDIDATE}/tests/a.cjs:1:1)`);
  assert.deepEqual(readSite(deep), { name: "Error", code: null, ...NO_FRAMES }, "the stack scan is still bounded");
});

test("only frames of the candidate's own tests and scripts are kept, never a nested dependency or a cause", () => {
  assert.deepEqual(readSite([
    "Two-instance qualification failed: Error: x",
    "    at a (/tmp/pkg/candidate/node_modules/y/candidate/scripts/ok.js:5:5)",
    "    at b (/tmp/not-candidate/scripts/ok.js:5:5)",
    "    at c (/tmp/xcandidate/tests/ok.js:5:5)",
    `    at d (file://${CANDIDATE}/tests/local-supabase/helpers.mjs?tsx-namespace=1:41:9)`,
  ]), { name: "Error", code: null, f1: "helpers.mjs", l1: 41, f2: null, l2: null, f3: null, l3: null, ...NO_WS });
  assert.deepEqual(readSite([
    "Two-instance qualification failed: Error: outer",
    `    at a (${CANDIDATE}/tests/outer.cjs:1:1)`,
    "    at process.processTicksAndRejections (node:internal/process/task_queues:105:5) {",
    "  [cause]: Error: inner",
    `      at b (${CANDIDATE}/tests/inner.cjs:2:2)`,
  ]), { name: "Error", code: null, f1: "outer.cjs", l1: 1, f2: null, l2: null, f3: null, l3: null, ...NO_WS }, "the stack ends at the first non-frame line");
});

test("a path with a space or a parenthesis loses its frame instead of leaking or breaking the reader", () => {
  const site = readSite([
    "Two-instance qualification failed: Error: x",
    "    at a (/home/me/dir with space/candidate/tests/a.cjs:1:1)",
    "    at b (/home/me/dir (1)/candidate/tests/b.cjs:2:2)",
    `    at c (${CANDIDATE}/tests/c.cjs:3:3)`,
  ]);
  assert.deepEqual(site, { name: "Error", code: null, f1: "c.cjs", l1: 3, f2: null, l2: null, f3: null, l3: null, ...NO_WS });
});

test("a failure site is stored once in the ledger and never changes which generations count as complete", () => {
  const site = { name: "AssertionError", code: "ERR_ASSERTION", f1: "two-instance-qualification.cjs", l1: 802,
    f2: null, l2: null, f3: null, l3: null, ...NO_WS };
  const line = failureSiteLine(site);
  assert.match(line, /^CINE026_NESTED {"ev":"failure_site",/);
  const context = { startedMs: 0, nowMs: () => 1 };
  const state = {};
  observeProgressLine(state, 'CINE026_NESTED {"ev":"tap_ready"}', context);
  const before = nestedProblems({ progress: state.progress });
  assert.equal(observeProgressLine(state, line, context), true);
  assert.deepEqual(state.progress.nested.failureSite, site);
  assert.deepEqual(state.progress.nested.invalid, { duplicate: 0, orphan: 0, outOfOrder: 0, overflow: 0, rejected: 0 });
  assert.deepEqual(nestedProblems({ progress: state.progress }), before, "a valid site changes no nested problem");
  observeProgressLine(state, line, context);
  assert.equal(state.progress.nested.invalid.duplicate, 1, "a second site is a duplicate");
  assert.ok(nestedProblems({ progress: state.progress }).includes("invalid_events"));
  const forged = {};
  observeProgressLine(forged, 'CINE026_NESTED {"ev":"failure_site","name":"Error","code":null,"f1":"a.cjs","l1":1,"f2":null,"l2":null,"f3":null}', context);
  assert.equal(forged.progress.nested.failureSite, null, "a missing field is rejected");
  assert.equal(forged.progress.nested.invalid.rejected, 1);
});

test("the relay accepts a failure site only in the exact schema", () => {
  const relay = createRelay({ gateB: true });
  const line = failureSiteLine({ name: "Error", code: null, f1: "x.cjs", l1: 5, f2: null, l2: null, f3: null, l3: null, ...NO_WS });
  assert.equal(relay(line, true), line);
  assert.equal(relay(line.replace('"l1":5', '"l1":"5"'), true), 'CINE026_NESTED {"ev":"rejected"}');
  const progress = createRelay({ gateB: false });
  assert.equal(progress(line, true), 'CINE026_NESTED {"ev":"rejected"}', "outside Gate B it is refused");
});

test("only canonical lines rebuilt from allowlisted fields can leave a nested process (secret canaries never do)", () => {
  const cases = [
    [`[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":7,"ms":412,"kind":"http","status":202,"url":"https://${CANARY}","token":"${CANARY}","startedAt":"${CANARY}"}`,
      `[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":7,"ms":412,"kind":"http","status":202}`],
    [`[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":7,"ms":1500,"kind":"transport","category":"client_deadline","phase":"unobserved","code":"ABORT_ERR","startedAt":"2026-11-24T05:00:00.000Z","note":"${CANARY}"}`,
      `[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":7,"ms":1500,"kind":"transport","category":"client_deadline","code":"ABORT_ERR","phase":"unobserved","startedAt":"2026-11-24T05:00:00.000Z"}`],
    [`[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":7,"ms":380,"kind":"http","status":202,"conn":"new","connAgeMs":0,"sinceLastUseMs":12,"try":2,"socket":"${CANARY}"}`,
      `[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":7,"ms":380,"kind":"http","status":202,"conn":"new","connAgeMs":0,"sinceLastUseMs":12,"try":2}`],
    // Connection and try fields are kept only as tokens and non-negative integers.
    [`[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":7,"ms":380,"kind":"http","status":202,"conn":"has spaces ${CANARY}","connAgeMs":-1,"sinceLastUseMs":1.5,"try":"2"}`,
      `[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":7,"ms":380,"kind":"http","status":202}`],
    [`[CINEMATCH_REALTIME_OUTBOX] {"r":"abcdef01","v":7,"attempt":1,"outcome":"marked","room":"${CANARY}"}`,
      `[CINEMATCH_REALTIME_OUTBOX] {"r":"abcdef01","v":7,"attempt":1,"outcome":"marked"}`],
    [`[CINEMATCH_REALTIME_ATTEMPT_FAILURE] transport ${CANARY}`, "[CINEMATCH_REALTIME_ATTEMPT_FAILURE] transport"],
    [`[CINEMATCH_DB_CAPACITY] {"host":"${CANARY}"}`, "[CINEMATCH_DB_CAPACITY]"],
    [`[CINEMATCH_DB_CONNECTION_ERROR] {"code":"ECONNRESET","phase":"idle","host":"${CANARY}","message":"${CANARY}"}`,
      `[CINEMATCH_DB_CONNECTION_ERROR] {"code":"ECONNRESET","phase":"idle"}`],
    [`[CINEMATCH_DB_CONNECTION_ERROR] ${CANARY}`, "[CINEMATCH_DB_CONNECTION_ERROR] {}"],
    [`dispatch failed for ${CANARY} {"category":"outbox_lock_timeout"}`, 'Room notification dispatch failed; retry remains pending. {"category":"outbox_lock_timeout"}'],
    [`uncaughtException: Error: read ECONNRESET at ${CANARY}`, "uncaughtException: ECONNRESET"],
  ];
  for (const [raw, expected] of cases) {
    const clean = sanitizeLine(raw);
    assert.equal(clean, expected);
    assert.doesNotMatch(clean, /hunter2|supabase\.co|9f1c|SECRET/);
    assert.equal(sanitizeLine(clean), clean, "the canonical form is a fixed point, which the relay relies on");
  }
  for (const dropped of ["GET /api/rooms/abc 200 in 12ms", `Authorization: Bearer ${CANARY}`, "", "[CINEMATCH_REALTIME_ATTEMPT] {not json",
    `[CINEMATCH_REALTIME_ATTEMPT] {"r":"nothex","v":1,"ms":1}`, `[CINEMATCH_REALTIME_ATTEMPT] [1,2]`]) {
    assert.equal(sanitizeLine(dropped), null, dropped);
  }
});

test("sanitizer enforces strict per-field types, enumerations and bounds fail-closed (GH-101 N2)", () => {
  const attempt = extra => sanitizeLine("[CINEMATCH_REALTIME_ATTEMPT] " + JSON.stringify({
    r: "abcdef01", v: 7, ms: 380, kind: "http", status: 202, ...extra,
  }));
  const core = '[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":7,"ms":380,"kind":"http","status":202}';

  // Valid boundary values pass through and remain canonical fixed points.
  for (const [extra, expected] of [
    [{ conn: "new", connAgeMs: 0, sinceLastUseMs: 0, try: 1 },
      '[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":7,"ms":380,"kind":"http","status":202,"conn":"new","connAgeMs":0,"sinceLastUseMs":0,"try":1}'],
    [{ conn: "reused", connAgeMs: MAX_DURATION_MS, sinceLastUseMs: MAX_DURATION_MS, try: 2 },
      `[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":7,"ms":380,"kind":"http","status":202,"conn":"reused","connAgeMs":${MAX_DURATION_MS},"sinceLastUseMs":${MAX_DURATION_MS},"try":2}`],
    [{ conn: "unobserved" },
      '[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":7,"ms":380,"kind":"http","status":202,"conn":"unobserved"}'],
  ]) {
    const clean = attempt(extra);
    assert.equal(clean, expected);
    assert.equal(sanitizeLine(clean), clean);
  }

  // Numbers must never leak into string/enum fields, and try/connAgeMs/sinceLastUseMs enforce strict bounds.
  for (const bad of [
    { conn: 5 },
    { conn: 0 },
    { conn: "NEW" },
    { conn: "pooled" },
    { conn: true },
    { conn: ["new"] },
    { try: 0 },
    { try: 3 },
    { try: 999 },
    { try: -1 },
    { try: 1.5 },
    { try: "1" },
    { try: "2" },
    { try: true },
    { connAgeMs: -1 },
    { connAgeMs: 1.5 },
    { connAgeMs: "100" },
    { connAgeMs: MAX_DURATION_MS + 1 },
    { connAgeMs: Number.MAX_SAFE_INTEGER },
    { sinceLastUseMs: -1 },
    { sinceLastUseMs: 1.5 },
    { sinceLastUseMs: "100" },
    { sinceLastUseMs: MAX_DURATION_MS + 1 },
    { sinceLastUseMs: Number.MAX_SAFE_INTEGER },
    { startedAt: 12345 },
    { category: 0 },
    { category: "not_a_category" },
    { phase: 1 },
    { phase: "not_a_phase" },
    { code: 42 },
    { code: "lowercase_code" },
  ]) {
    assert.equal(attempt(bad), core, "expected fail-closed drop for " + JSON.stringify(bad));
  }

  // Invalid core types (numeric kind/outcome, out-of-range status, negative ms) are also dropped fail-closed.
  assert.equal(
    sanitizeLine('[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":-1,"ms":-5,"kind":1,"status":99}'),
    '[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01"}',
  );
  assert.equal(
    sanitizeLine('[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":1,"ms":10,"kind":"ws","status":600}'),
    '[CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":1,"ms":10}',
  );
  assert.equal(
    sanitizeLine('[CINEMATCH_REALTIME_OUTBOX] {"r":"abcdef01","v":7,"attempt":"1","outcome":1}'),
    '[CINEMATCH_REALTIME_OUTBOX] {"r":"abcdef01","v":7}',
  );
  assert.equal(
    sanitizeLine('[CINEMATCH_REALTIME_OUTBOX] {"r":"abcdef01","v":7,"attempt":1,"outcome":"unexpected"}'),
    '[CINEMATCH_REALTIME_OUTBOX] {"r":"abcdef01","v":7,"attempt":1}',
  );
});

// A real parent process, preloaded with the tap, starts nested processes the way the pinned Gate B does.
const PARENT = `
const { spawn } = require("node:child_process");
const node = process.execPath;
const run = (args, options = { stdio: ["ignore", "pipe", "pipe"] }) => new Promise(resolve => {
  const child = spawn(node, args, { env: process.env, ...options });
  child.stdout?.on("data", () => {});
  child.once("close", resolve);
});
(async () => {
  const body = 'console.log("[CINEMATCH_REALTIME_ATTEMPT] {\\\\"r\\\\":\\\\"abcdef01\\\\",\\\\"v\\\\":1,\\\\"ms\\\\":5,\\\\"kind\\\\":\\\\"http\\\\",\\\\"status\\\\":202,\\\\"token\\\\":\\\\"hunter2\\\\"}"); console.log("room 9f1c joined host-secret"); console.error("[CINEMATCH_DB_CAPACITY] {}"); console.log("[CINEMATCH_DB_CAPACITY] opts=" + (process.env.NODE_OPTIONS ?? ""));';
  await run(["-e", body, "scripts/realtime-worker.ts"]);
  await run(["-e", "process.exit(3)", "scripts/realtime-worker.ts"]);
  await run(["-e", "console.log('Authorization: Bearer abc')", "dist/bin/next"]);
  await run(["-e", "setTimeout(() => {}, 1000)", "cine018-commit-fault.ts"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  await run(["-e", "1", "unrelated-tool"]);
})();
`;

test("a preloaded Gate B process reports every nested generation, lifecycle and sanitized diagnostics", () => {
  const run = spawnSync(process.execPath, ["--require", TAP, "-e", PARENT], {
    encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=256 --require " + TAP },
  });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.split(/\r?\n/);
  assert.ok(lines.includes('CINE026_NESTED {"ev":"tap_ready"}'));
  assert.ok(lines.includes('CINE026_STREAM worker 1 [CINEMATCH_REALTIME_ATTEMPT] {"r":"abcdef01","v":1,"ms":5,"kind":"http","status":202}'), run.stdout);
  assert.ok(lines.includes("CINE026_STREAM worker 1 [CINEMATCH_DB_CAPACITY]"));
  assert.ok(!lines.some(line => /hunter2|host-secret|Authorization|9f1c|opts=/.test(line)), "raw and untagged output is never forwarded:\n" + run.stdout);
  const state = {};
  const relay = createRelay({ gateB: true });
  for (const line of lines) {
    const relayed = relay(line, true);
    if (relayed) observeProgressLine(state, relayed, { startedMs: 0, nowMs: () => 1 });
  }
  const { nested } = state.progress;
  assert.deepEqual(nested.generations, { app: 1, worker: 2, fault: 1 });
  const find = (kind, n) => nested.streams.find(item => item.kind === kind && item.n === n);
  assert.deepEqual([find("worker", 1).piped, find("worker", 1).forwarded, find("worker", 1).dropped, find("worker", 1).exit], [true, 3, 1, "exited"]);
  assert.equal(find("worker", 1).received, 3);
  assert.equal(find("worker", 2).exit, "failed");
  assert.deepEqual([find("app", 1).piped, find("app", 1).forwarded, find("app", 1).dropped, find("app", 1).exit], [true, 0, 1, "exited"]);
  // fault committers run with ignored stdio: reported as not attached, still with a terminal record
  assert.deepEqual([find("fault", 1).piped, find("fault", 1).exit], [false, "exited"]);
  assert.deepEqual(nested.invalid, { duplicate: 0, orphan: 0, outOfOrder: 0, overflow: 0, rejected: 0 });
  // an unrelated tool is neither attached to nor reported, and the candidate's own readers still got every line
  assert.equal(nested.streams.length, 4);
  assert.ok(nestedProblems({ progress: state.progress }).includes("worker_crashed"));
});

test("an error inside the tap cannot change a nested process or its result", () => {
  const run = spawnSync(process.execPath, ["--require", TAP, "-e", `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "process.exit(7)", "scripts/realtime-worker.ts"], { stdio: "ignore" });
    child.once("close", code => { console.log("CHILD_CODE " + code); });
  `], { encoding: "utf8" });
  assert.match(run.stdout, /CHILD_CODE 7/);
  assert.equal(run.status, 0);
});

function pinnedTwoInstanceSource() {
  const local = path.resolve("candidate/tests/local-supabase/two-instance-qualification.cjs");
  if (fs.existsSync(local)) return fs.readFileSync(local, "utf8");
  try {
    const workflow = fs.readFileSync(path.join(__dirname, "../../.github/workflows/cine026-hosted-qualification.yml"), "utf8");
    const pin = /CANDIDATE:\s*([0-9a-f]{40})/.exec(workflow)?.[1];
    return execFileSync("git", ["show", pin + ":tests/local-supabase/two-instance-qualification.cjs"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 5_000_000 });
  } catch {
    return null;
  }
}

// Drift guard: the generations Gate B must report are the call sites on the pinned success path. A repin that
// adds, removes or reorders a nested process fails here, so the table is revisited on purpose.
test("the expected nested generations equal the spawn call sites of the pinned Gate B source", t => {
  const source = pinnedTwoInstanceSource();
  if (!source) {
    assert.ok(!process.env.CI, "the candidate source must be available in CI");
    t.skip("candidate source unavailable outside CI");
    return;
  }
  const count = pattern => (source.match(pattern) ?? []).length;
  assert.equal(count(/=\s*spawnNextInstance\(/g), EXPECTED_NESTED.app);
  assert.equal(count(/=\s*spawnWorker\(/g), EXPECTED_NESTED.worker);
  assert.equal(count(/(?<!function\s)crashAfterAuthorityCommit\(\{/g), EXPECTED_NESTED.fault);
  // no other process is started by spawn() in that file (execFileSync children are not long-lived and are not tapped)
  assert.equal(count(/(?<![\w.])spawn\(/g), 3);
});

// Feeds the tap's output of a real parent process through the relay into a fresh ledger.
function ledgerOf(stdout) {
  const state = {};
  const relay = createRelay({ gateB: true });
  for (const line of stdout.split(/\r?\n/)) {
    const relayed = relay(line, true);
    if (relayed) observeProgressLine(state, relayed, { startedMs: 0, nowMs: () => 1 });
  }
  return state.progress.nested;
}

test("a real stop through child.kill is recorded before the exit; a kill that bypasses it is not", () => {
  const run = spawnSync(process.execPath, ["--require", TAP, "-e", `
    const { spawn } = require("node:child_process");
    const start = () => spawn(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000)", "scripts/realtime-worker.ts"],
      { stdio: ["ignore", "pipe", "pipe"] });
    const ready = child => new Promise(resolve => child.stdout.once("data", resolve));
    const closed = child => new Promise(resolve => child.once("close", resolve));
    (async () => {
      const planned = start();
      await ready(planned);
      planned.kill("SIGKILL"); // how the pinned stopChild() stops every nested process
      await closed(planned);
      const outside = start();
      await ready(outside);
      process.kill(outside.pid, "SIGKILL"); // not through the child handle: nobody recorded asking for it
      await closed(outside);
    })();
  `], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const nested = ledgerOf(run.stdout);
  const [planned, outside] = nested.streams;
  assert.deepEqual([planned.killRequested, planned.exit, Boolean(planned.eof.out && planned.eof.err)], [true, "killed", true]);
  // POSIX reports the signal (an unrequested kill); Windows has no signals and reports exit code 1 (a crash). Gate B
  // rejects both, and only a requested kill passes.
  assert.deepEqual([outside.killRequested, outside.exit, Boolean(outside.eof.out && outside.eof.err)],
    [false, process.platform === "win32" ? "failed" : "killed", true]);
  assert.deepEqual(nested.invalid, { duplicate: 0, orphan: 0, outOfOrder: 0, overflow: 0, rejected: 0 });
  const kill = run.stdout.split(/\r?\n/).findIndex(line => line.includes('"ev":"kill","kind":"worker","n":1'));
  const exit = run.stdout.split(/\r?\n/).findIndex(line => line.includes('"ev":"exit","kind":"worker","n":1'));
  assert.ok(kill >= 0 && kill < exit, "the request precedes the exit");
});

function nextAppDir() {
  const dirs = [process.env.CINE026_NEXT_APP_DIR, path.resolve("candidate")].filter(Boolean);
  return dirs.find(dir => fs.existsSync(path.join(dir, "node_modules/next/dist/bin/next")));
}

// The pinned Gate B runs the app as `next dev`, which forks the real server with inherited stdio, and stops it with
// child.kill("SIGKILL") on the parent only. Requiring the end of both output streams is sound only if that server
// does not outlive its parent while holding the pipes. This runs the real `next dev` of the candidate's locked
// dependencies through the candidate's own start and stop helpers on the runner's OS and records what happens, in
// separate observations:
//   * whether each stream ended and how long it took (the real Gate B leaves only a few seconds before it exits),
//   * whether the server port closed,
//   * on POSIX, which processes of that process group are still alive.
// The observations are printed as a diagnostic. They only become assertions once Gate B is admitted: admission is
// coupled to this evidence, so it cannot be granted while the observed window does not end the streams.
test("real next dev stopped like Gate B stops it: observations are recorded, and admission requires them to be clean", { timeout: 180_000 }, async t => {
  const dir = nextAppDir();
  if (!dir) {
    assert.ok(!process.env.CI, "the candidate's locked Next.js must be available in CI");
    t.skip("no Next.js app directory outside CI");
    return;
  }
  const net = require("node:net");
  const { spawn, spawnSync } = require("node:child_process");
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port: free } = server.address();
      server.close(() => resolve(free));
    });
  });
  const posix = process.platform !== "win32";
  // Its own process group on POSIX, so that anything the test leaves behind can be removed by group.
  // The candidate's own helpers start and stop the app, exactly as the pinned Gate B does (`spawnNextInstance` adds the
  // candidate's parent guard, `stopChild` is the stop Gate B uses). Measuring a hand-written `next dev` spawn would not
  // observe the candidate's repair, so a candidate without these helpers cannot be observed at all.
  const helper = path.join(dir, "tests/local-supabase/two-instance-qualification.cjs");
  if (!fs.existsSync(helper)) {
    assert.ok(!process.env.CI, "the candidate must provide its Gate B process helpers (spawnNextInstance, stopChild)");
    t.skip("the Next.js app directory has no Gate B process helpers outside CI");
    return;
  }
  const parent = spawn(process.execPath, ["--require", TAP, "-e", `
    const { spawnNextInstance, stopChild } = require(${JSON.stringify(helper)});
    const proc = spawnNextInstance({ cwd: ${JSON.stringify(dir)}, port: ${port},
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" } });
    const child = proc.child;
    let killedAt = null;
    for (const name of ["stdout", "stderr"]) {
      child[name].on("end", () => console.log("PARENT_END " + name + " " + (killedAt === null ? -1 : Date.now() - killedAt)));
    }
    const deadline = Date.now() + 120000;
    const poll = setInterval(async () => {
      if (/ready|Ready/.test(proc.getLogs())) {
        clearInterval(poll);
        console.log("PARENT_READY");
        killedAt = Date.now();
        const stopped = await stopChild(proc);
        console.log("PARENT_STOP " + (stopped === true));
      } else if (Date.now() > deadline || child.exitCode !== null) {
        clearInterval(poll);
        console.log("PARENT_NOT_READY");
        await stopChild(proc);
      }
    }, 200);
  `], { env: { ...process.env, CI: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: posix });
  let out = "";
  parent.stdout.on("data", data => { out += data; });
  let err = "";
  parent.stderr.on("data", data => { err = (err + data).slice(-600); });
  const until = async (predicate, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 100))) if (predicate()) return true;
    return predicate();
  };
  const portClosed = () => new Promise(resolve => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolve(false); });
    socket.once("error", () => resolve(true));
  });
  try {
    assert.ok(await until(() => /PARENT_READY|PARENT_NOT_READY/.test(out), 150_000), "next dev never reported; probe stderr tail: " + err.replace(/\s+/g, " ").trim());
    assert.match(out, /PARENT_READY/, "next dev did not become ready");
    const ended = name => {
      const match = new RegExp("PARENT_END " + name + " (-?\\d+)").exec(out);
      return match ? Number(match[1]) : null;
    };
    const stopReport = /^PARENT_STOP ([^\r\n]+)\r?\n/m;
    await until(() => ended("stdout") !== null && ended("stderr") !== null && stopReport.test(out), 20_000);
    const nested = ledgerOf(out);
    const app = nested.streams.find(stream => stream.kind === "app" && stream.n === 1);
    // The tap itself behaves on every OS: the request is recorded and the exit is a kill.
    assert.equal(app?.killRequested, true, "the kill request is recorded");
    assert.equal(app?.exit, "killed", "the exit is a signal exit");
    const observation = {
      platform: process.platform, nextStdoutEndedAfterMs: ended("stdout"), nextStderrEndedAfterMs: ended("stderr"),
      tapEofOut: Boolean(app.eof.out), tapEofErr: Boolean(app.eof.err), portClosedAfterWait: await portClosed(),
    };
    if (posix) {
      // Names and ids of what is still alive in the process group; nothing from their environment or arguments.
      const ps = spawnSync("ps", ["-o", "pid=,ppid=,pgid=,stat=,comm=", "-g", String(parent.pid)], { encoding: "utf8" });
      observation.processGroupAfter = (ps.stdout ?? "").split("\n").map(line => line.trim()).filter(Boolean).slice(0, 10);
    }
    t.diagnostic("OBSERVATION " + JSON.stringify(observation));
    process.stdout.write("# CINE026_NEXT_DEV_OBSERVATION " + JSON.stringify(observation) + "\n");
    assert.equal(stopReport.exec(out)?.[1], "true", "candidate stopChild must report successful shutdown");
    if (require("./qualification.cjs").GATE_B_ADMITTED) {
      assert.ok(observation.nextStdoutEndedAfterMs !== null && observation.nextStderrEndedAfterMs !== null, "the forked server held the output pipes");
      assert.ok(observation.tapEofOut && observation.tapEofErr, "the tap saw the end of both streams");
      assert.equal(observation.portClosedAfterWait, true, "the server port is closed");
      assert.ok(Math.max(observation.nextStdoutEndedAfterMs, observation.nextStderrEndedAfterMs) <= 3_000, "the streams end inside the few seconds Gate B leaves");
    }
  } finally {
    parent.kill("SIGKILL");
    // Best effort: never leave a server behind on the runner or the developer machine.
    if (posix) { try { process.kill(-parent.pid, "SIGKILL"); } catch { /* group already gone */ } }
  }
});

test("a timed-out wait for a broadcast hint reports only the version waited for and what had been received", () => {
  const frame = `    at Timeout._onTimeout (${CANDIDATE}/tests/local-supabase/two-instance-qualification.cjs:357:9)`;
  const wait = { want: 9, seenMax: 8, seenCount: 3 };
  assert.deepEqual(readSite(["Two-instance qualification failed: Error: Timed out waiting for WS version 9; saw [6,7,8]", frame]),
    { name: "Error", code: null, f1: "two-instance-qualification.cjs", l1: 357, f2: null, l2: null, f3: null, l3: null, ...wait });
  assert.deepEqual(readSite(["Two-instance qualification failed: Error: Timed out waiting for WS version 8; saw []", frame]),
    { name: "Error", code: null, f1: "two-instance-qualification.cjs", l1: 357, f2: null, l2: null, f3: null, l3: null,
      want: 8, seenMax: null, seenCount: 0 }, "nothing received is a count of zero");
  assert.deepEqual(readSite(["Two-instance qualification failed: Error: Timed out waiting for WS version 8; saw [1,,3]", frame]),
    { name: "Error", code: null, f1: "two-instance-qualification.cjs", l1: 357, f2: null, l2: null, f3: null, l3: null,
      want: 8, seenMax: 3, seenCount: 2 }, "a hint without a version is not counted");
  assert.equal(readSite(["Two-instance qualification failed: Error: Timed out waiting for WS version 99999999; saw [1]", frame]).want, null,
    "a version of more than seven digits is not read");
  assert.equal(readSite(["Two-instance qualification failed: Error: Timed out waiting for WS version 9; saw [1,x]", frame]).want, null,
    "anything but digits and commas in the list is not read");
  assert.equal(readSite(["Two-instance qualification failed: Error: another message", frame]).want, null);
  assert.equal(readSite([frame, "Timed out waiting for WS version 9; saw [1]"]), null, "the sentence counts only on the failure header line");
});

test("the wait sentence cannot carry anything but integers into the site", () => {
  const site = readSite([`Two-instance qualification failed: Error: ${CANARY} Timed out waiting for WS version 12; saw [1,2] ${CANARY}`,
    `    at run (${CANDIDATE}/tests/local-supabase/two-instance-qualification.cjs:9:2)`]);
  assert.deepEqual(site, { name: "Error", code: null, f1: "two-instance-qualification.cjs", l1: 9, f2: null, l2: null, f3: null, l3: null,
    want: 12, seenMax: 2, seenCount: 2 });
  const emitted = failureSiteLine(site);
  assert.ok(!/hunter2|SECRET|supabase\.co|9f1c/.test(emitted), emitted);
  assert.equal(failureSiteLine({ ...site, want: "12" }), null, "a version must be an integer");
  assert.equal(failureSiteLine({ ...site, seenMax: -1 }), null);
  assert.equal(failureSiteLine({ ...site, seenCount: 1.5 }), null);
  const { want, ...incomplete } = site;
  assert.equal(failureSiteLine(incomplete), null, "a missing field rejects the event");
  const state = {};
  const context = { startedMs: 0, nowMs: () => 1 };
  observeProgressLine(state, 'CINE026_NESTED {"ev":"tap_ready"}', context);
  assert.equal(observeProgressLine(state, emitted, context), true);
  assert.deepEqual(state.progress.nested.failureSite, site);
  const forged = {};
  observeProgressLine(forged, 'CINE026_NESTED {"ev":"tap_ready"}', context);
  observeProgressLine(forged, emitted.replace('"want":12', '"want":"12"'), context);
  assert.equal(forged.progress.nested.failureSite, null, "the ledger refuses a version that is not an integer");
});

test("the summary line names the version a failed wait was for", () => {
  const frames = { f1: "two-instance-qualification.cjs", l1: 357, f2: null, l2: null, f3: null, l3: null };
  assert.equal(failureSiteText({ name: "Error", code: null, ...frames, want: 9, seenMax: 8, seenCount: 3 }),
    "Error at two-instance-qualification.cjs:357; waiting for WS version 9, received 3 (highest 8)");
  assert.equal(failureSiteText({ name: "Error", code: null, ...frames, want: 9, seenMax: null, seenCount: 0 }),
    "Error at two-instance-qualification.cjs:357; waiting for WS version 9, received 0");
  assert.equal(failureSiteText({ name: "Error", code: null, ...frames, ...NO_WS }), "Error at two-instance-qualification.cjs:357");
});
