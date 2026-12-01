/**
 * POST /api/admin/hardware-notice – 하드웨어 변경 알림 확인(닫기) (관리자 전용) – [Phase 3]
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    getContainer().tierService.acknowledgeNotice();
    return ok({ acknowledged: true });
  });
}
