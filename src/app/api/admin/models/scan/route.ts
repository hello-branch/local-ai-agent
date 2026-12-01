/**
 * GET /api/admin/models/scan – 모델 폴더 스캔 (관리자 전용) – [Phase 3]
 * =============================================================================
 * data/models/ 에서 아직 등록하지 않은 .gguf 파일을 찾아 GGUF 헤더 정보·정책 사전 검사 결과를 돌려준다.
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    return ok(await getContainer().modelAdminService.scan());
  });
}
