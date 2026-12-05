import { assertSameOriginCsrf } from "@/lib/server/auth/csrfGuard";
import { enforceRoomRateLimit } from "@/lib/server/auth/roomRateLimit";
import { handleGuestApiError, privateJsonResponse } from "@/lib/server/auth/guestResponse";
import { getRoomAuthorityStore } from "@/lib/server/room/roomStore";
import { createRoomWithSession, parseJsonBodySafe } from "@/lib/server/room/roomSnapshot";
import { notifyAfterCommit } from "@/lib/server/realtime/notifyAfterCommit";
import { observeRoomOperation } from "@/lib/server/observability/roomMetrics";

/**
 * POST /api/rooms
 * Creates a new room in LOBBY state with a cryptographically random 6-character code,
 * assigns HOST capability cookie, and returns a secret-free room snapshot + invite path.
 */
export async function POST(request: Request) {
  return observeRoomOperation("create", async (obs) => {
    try {
      assertSameOriginCsrf(request);
      await enforceRoomRateLimit(request, "create");
      const store = getRoomAuthorityStore();
      const body = await parseJsonBodySafe(request);
      const result = await createRoomWithSession(request, body, store);
      obs.setRoomId(result.room.roomId);
      await notifyAfterCommit(store, result.room.roomId);

      return privateJsonResponse(
        {
          room: result.room,
          viewer: result.viewer,
        },
        201,
        result.cookie
      );
    } catch (err) {
      return handleGuestApiError(err);
    }
  });
}
