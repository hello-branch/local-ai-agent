/**
 * GET /api/admin/eval/:id – 평가 실행 상세 (세트별 점수 + 문항별 결과) – [Phase 4]
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    const { id } = await params;
    return ok(getContainer().evalService.getRun(id));
  });
}
