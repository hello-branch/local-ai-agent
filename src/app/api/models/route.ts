/**
 * GET /api/models – 등록된 모델 목록
 * =============================================================================
 * config/models.jsonc의 모델에 정책 검사 결과(중국 모델·라이선스)와 파일 존재 여부를 붙여 돌려준다.
 * 정책을 위반한 모델은 목록에는 보이지만 로드할 수 없다.
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request);
    return ok(getContainer().modelService.list());
  });
}
