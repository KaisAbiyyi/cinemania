import { afterEach, expect, it, vi } from "vitest";
import { createSupabasePublisher } from "@/lib/server/realtime/supabasePublisher";
import { PermanentPublicationError, PublicationAuthorizationError, PublicationDeferredError } from "@/lib/server/realtime/dispatch";
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("sends a private version-only broadcast with the server key", async () => {
  let url = "";
  let init: RequestInit | undefined;
  const publisher = createSupabasePublisher("https://exampleproject.supabase.co", "server-key", async (input, options) => {
    url = String(input); init = options; return new Response(null, { status: 202 });
  });
  await publisher({ roomId: "d75a3c4c-c516-4b88-9803-0261932e62ac", version: 3 });
  expect(url).toContain("/realtime/v1/api/broadcast/");
  expect(url).toContain("private=true");
  expect(init?.redirect).toBe("error");
  expect(JSON.parse(String(init?.body))).toEqual({ roomId: "d75a3c4c-c516-4b88-9803-0261932e62ac", version: 3 });
  expect(new Headers(init?.headers).get("apikey")).toBe("server-key");
});

it("throws on a rejected broadcast and rejects invalid origin configuration", async () => {
  expect(() => createSupabasePublisher("http://evil.invalid", "key")).toThrow();
  const publisher = createSupabasePublisher("https://exampleproject.supabase.co", "key", async () => new Response(null, { status: 403 }));
  await expect(publisher({ roomId: "room", version: 1 })).rejects.toThrow();
});

it.each([401, 403])("backs off provider authorization status %s and emits a bounded diagnostic", async status => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const send = vi.fn(async () => new Response("synthetic upstream detail", { status }));
  const publish = createSupabasePublisher("https://exampleproject.supabase.co", "synthetic-key", send);
  const hint = { roomId: "synthetic-room", version: 1 };
  await expect(publish(hint)).rejects.toBeInstanceOf(PublicationAuthorizationError);
  await expect(publish(hint)).rejects.toBeInstanceOf(PublicationAuthorizationError);
  expect(send).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledTimes(1);
  expect(log.mock.calls.flat().join(" ")).not.toMatch(/synthetic-(key|room)|upstream detail/);
  clock.mockReturnValue(70_000);
  await expect(publish(hint)).rejects.toBeInstanceOf(PublicationAuthorizationError);
  expect(send).toHaveBeenCalledTimes(2);
});

it("accepts explicitly enabled loopback HTTP only outside production", () => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("CINEMATCH_ALLOW_LOCAL_REALTIME", "true");
  expect(() => createSupabasePublisher("http://127.0.0.1:54321", "key")).not.toThrow();
  expect(() => createSupabasePublisher("http://localhost:54321", "key")).not.toThrow();
  for (const bad of ["http://127.0.0.2:54321", "http://127.1:54321", "http://localhost.evil:54321", "http://user@localhost:54321", "http://localhost:54321/path", "http://localhost:54321?x=1", "http://localhost:54321/#x", "https://project.supabase.co:444"]) {
    expect(() => createSupabasePublisher(bad, "key")).toThrow();
  }
  vi.stubEnv("CINEMATCH_ALLOW_LOCAL_REALTIME", "false");
  expect(() => createSupabasePublisher("http://127.0.0.1:54321", "key")).toThrow();
  vi.stubEnv("CINEMATCH_ALLOW_LOCAL_REALTIME", "true");
  vi.stubEnv("NODE_ENV", "production");
  expect(() => createSupabasePublisher("http://127.0.0.1:54321", "key")).toThrow();
  expect(() => createSupabasePublisher("https://project.supabase.co", "key")).not.toThrow();
});

it.each([500, 503] as const)("defers further sends for 5s after provider outage (%s) without a second request", async fault => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const send = vi.fn(async () => new Response(null, { status: fault }));
  const publish = createSupabasePublisher("https://exampleproject.supabase.co", "synthetic-key", send as unknown as typeof fetch);
  const hint = { roomId: "synthetic-room", version: 1 };
  await expect(publish(hint)).rejects.not.toBeInstanceOf(PublicationDeferredError);
  await expect(publish(hint)).rejects.toBeInstanceOf(PublicationDeferredError);
  await expect(publish({ roomId: "another-room", version: 9 })).rejects.toBeInstanceOf(PublicationDeferredError);
  expect(send).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(15_001);
  await expect(publish(hint)).rejects.not.toBeInstanceOf(PublicationDeferredError);
  expect(send).toHaveBeenCalledTimes(2);
});

it("does not enter the outage cooldown for success or permanent rejection", async () => {
  vi.spyOn(Date, "now").mockReturnValue(10_000);
  vi.spyOn(console, "error").mockImplementation(() => {});
  let status = 202;
  const send = vi.fn(async () => new Response(null, { status }));
  const publish = createSupabasePublisher("https://exampleproject.supabase.co", "synthetic-key", send as unknown as typeof fetch);
  await publish({ roomId: "r", version: 1 });
  status = 413;
  await expect(publish({ roomId: "r", version: 2 })).rejects.toBeInstanceOf(PermanentPublicationError);
  status = 202;
  await publish({ roomId: "r", version: 2 });
  expect(send).toHaveBeenCalledTimes(3);
});

const timedOut = () => new DOMException("timed out", "TimeoutError");
const fetchFailed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("detail"), { code }) });
const publisherFor = (send: ReturnType<typeof vi.fn>) =>
  createSupabasePublisher("https://exampleproject.supabase.co", "synthetic-key", send as unknown as typeof fetch);

it("retries one timed-out request immediately and starts no cooldown when the retry succeeds", async () => {
  vi.spyOn(Date, "now").mockReturnValue(10_000);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let calls = 0;
  const send = vi.fn(async () => { if (++calls === 1) throw timedOut(); return new Response(null, { status: 202 }); });
  const publish = publisherFor(send);
  await expect(publish({ roomId: "r", version: 16 })).resolves.toBeUndefined();
  expect(send).toHaveBeenCalledTimes(2);
  // No cooldown: an unrelated hint is sent at once instead of being deferred for 5 s.
  await publish({ roomId: "other", version: 3 });
  expect(send).toHaveBeenCalledTimes(3);
});

it("starts the 5s cooldown only after the immediate retry fails too", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const send = vi.fn(async () => { throw timedOut(); });
  const publish = publisherFor(send);
  const hint = { roomId: "r", version: 16 };
  const failure = await publish(hint).catch(error => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(PublicationDeferredError);
  expect(send).toHaveBeenCalledTimes(2);
  await expect(publish(hint)).rejects.toBeInstanceOf(PublicationDeferredError);
  expect(send).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(15_001);
  await expect(publish(hint)).rejects.not.toBeInstanceOf(PublicationDeferredError);
  expect(send).toHaveBeenCalledTimes(4);
});

it.each([
  ["reset", () => fetchFailed("ECONNRESET")],
  ["closed", () => fetchFailed("UND_ERR_SOCKET")],
] as const)("also retries a connection that was %s once", async (_name, error) => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let calls = 0;
  const send = vi.fn(async () => { if (++calls === 1) throw error(); return new Response(null, { status: 202 }); });
  await publisherFor(send)({ roomId: "r", version: 2 });
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([
  ["dns", () => fetchFailed("ENOTFOUND")],
  ["connect timeout", () => fetchFailed("UND_ERR_CONNECT_TIMEOUT")],
  ["refused", () => fetchFailed("ECONNREFUSED")],
  ["tls", () => fetchFailed("CERT_HAS_EXPIRED")],
  ["redirect", () => new TypeError("fetch failed")],
  ["abort", () => Object.assign(new Error("x"), { name: "AbortError" })],
] as const)("does not retry a %s failure and enters the cooldown at once", async (_name, error) => {
  vi.spyOn(Date, "now").mockReturnValue(10_000);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const send = vi.fn(async () => { throw error(); });
  const publish = publisherFor(send);
  await expect(publish({ roomId: "r", version: 2 })).rejects.not.toBeInstanceOf(PublicationDeferredError);
  expect(send).toHaveBeenCalledTimes(1);
  await expect(publish({ roomId: "r", version: 3 })).rejects.toBeInstanceOf(PublicationDeferredError);
});

it.each([
  [401, PublicationAuthorizationError], [403, PublicationAuthorizationError], [413, PermanentPublicationError],
] as const)("never retries an HTTP %s response", async (status, expected) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const send = vi.fn(async () => new Response(null, { status }));
  await expect(publisherFor(send)({ roomId: "r", version: 1 })).rejects.toBeInstanceOf(expected);
  expect(send).toHaveBeenCalledTimes(1);
});

it("gives every attempt the same 1500 ms deadline", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const deadline = vi.spyOn(AbortSignal, "timeout");
  let calls = 0;
  const send = vi.fn(async () => { if (++calls === 1) throw timedOut(); return new Response(null, { status: 202 }); });
  await publisherFor(send)({ roomId: "r", version: 4 });
  expect(deadline.mock.calls).toEqual([[1500], [1500]]);
});

it("treats HTTP 422 Missing messages partition as a transient recoverable outage (never permanent/auth) and succeeds once 202 returns (GH-81 Phase A)", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const deadline = vi.spyOn(AbortSignal, "timeout");
  let status = 422;
  const send = vi.fn(async () => new Response(
    status === 422 ? JSON.stringify({ message: "UnprocessableEntity: Missing messages partition" }) : null,
    { status },
  ));
  const publish = createSupabasePublisher("https://exampleproject.supabase.co", "synthetic-key", send as unknown as typeof fetch);
  const hint = { roomId: "synthetic-room", version: 1 };

  // First attempt: HTTP 422 is NOT permanent (413) and NOT authorization (401/403); no immediate in-call retry.
  const thrown = await publish(hint).catch(error => error);
  expect(thrown).toBeInstanceOf(Error);
  expect(thrown.message).toBe("Realtime broadcast failed (422)");
  expect(thrown).not.toBeInstanceOf(PermanentPublicationError);
  expect(thrown).not.toBeInstanceOf(PublicationAuthorizationError);
  expect(thrown).not.toBeInstanceOf(PublicationDeferredError);
  expect(send).toHaveBeenCalledTimes(1);
  expect(deadline).toHaveBeenCalledWith(1500);
  // Raw 422 body and secret never leak into logs.
  expect(warn.mock.calls.flat().join(" ")).not.toMatch(/synthetic-key|synthetic-room|Missing messages partition/);
  expect(err).not.toHaveBeenCalled();

  // During the unchanged 5 s outage cooldown, callers defer without hitting the provider again.
  await expect(publish(hint)).rejects.toBeInstanceOf(PublicationDeferredError);
  expect(send).toHaveBeenCalledTimes(1);

  // After the cooldown elapses and the partition exists (HTTP 202), publishing succeeds cleanly.
  status = 202;
  clock.mockReturnValue(15_001);
  await expect(publish(hint)).resolves.toBeUndefined();
  expect(send).toHaveBeenCalledTimes(2);
});
