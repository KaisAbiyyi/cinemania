import type { NextRequest } from "next/server";
import { assertSameOriginCsrf } from "@/lib/server/auth/csrfGuard";
import { enforceRoomRateLimit } from "@/lib/server/auth/roomRateLimit";
import { readBoundedJson } from "@/lib/server/auth/requestBody";
import { requireRoomActor } from "@/lib/server/auth/roomAuth";
import { handleGuestApiError, privateJsonResponse } from "@/lib/server/auth/guestResponse";
import { getRoomAuthorityStore } from "@/lib/server/room/roomStore";
import { observeRoomOperation } from "@/lib/server/observability/roomMetrics";

/**
 * Deprecated Supabase Realtime token endpoint (GH-120).
 * CineMatch uses HTTP adaptive polling against GET /api/rooms/[roomId] and no longer requires
 * SUPABASE_JWT_SECRET in production. Security guards remain enforced; authorized callers receive 410 Gone.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ roomId: string }> }) {
  return observeRoomOperation("realtime_token", async (obs) => {
    try {
      assertSameOriginCsrf(request);
      const { roomId } = await context.params;
      obs.setRoomId(roomId);
      await enforceRoomRateLimit(request, "realtime-token", roomId);
      await readBoundedJson(request);
      const actor = await requireRoomActor(request, roomId, getRoomAuthorityStore());
      obs.setRoomId(actor.room.id);
      return privateJsonResponse(
        {
          error: "REALTIME_TRANSPORT_DEPRECATED",
          message:
            "Supabase Realtime transport has been replaced by HTTP adaptive polling. Poll GET /api/rooms/[roomId] instead.",
        },
        410
      );
    } catch (error) {
      return handleGuestApiError(error);
    }
  });
}
