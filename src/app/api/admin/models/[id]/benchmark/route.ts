/**
 * POST /api/admin/models/:id/benchmark – 로드된 모델 벤치마크 (관리자 전용) – [Phase 3]
 * =============================================================================
 * 한국어 Tool 호출 3건 + 생성 속도를 측정해 결과를 저장·반환한다. (수십 초 걸릴 수 있음)
 * 지금 로드된 모델만 측정할 수 있다.
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request, { admin: true });
    const { id } = await params;
    return ok(await getContainer().benchmarkService.run(user, id));
  });
}
