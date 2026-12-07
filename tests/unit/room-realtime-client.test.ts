import { expect, it, vi } from "vitest";
import { startRoomRealtime } from "@/lib/realtime/roomRealtime";

it("polls authoritative room snapshots over HTTP without calling realtime-token or Supabase", async () => {
  const requests: Array<{ url: string; credentials?: RequestCredentials; cache?: RequestCache }> = [];
  let version = 1;

  const get = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, credentials: init?.credentials, cache: init?.cache });
    return new Response(JSON.stringify({ room: { stateVersion: version } }), { status: 200 });
  });

  const snapshots: number[] = [];
  const handle = await startRoomRealtime({
    roomId: "a",
    fetcher: get as typeof fetch,
    onSnapshot: (snapshot) => snapshots.push(snapshot.room.stateVersion),
  });

  expect(requests).toEqual([{ url: "/api/rooms/a", credentials: "same-origin", cache: "no-store" }]);
  expect(snapshots).toEqual([1]);
  expect(handle.status()).toBe("live");

  version = 2;
  await handle.pollNow();
  expect(snapshots).toEqual([1, 2]);
  expect(requests.some((r) => r.url.includes("realtime-token"))).toBe(false);

  await handle();
  expect(handle.status()).toBe("closed");
});
