/**
 * /api/admin/models – 모델 목록·등록 (관리자 전용) – [Phase 3]
 * =============================================================================
 * GET  : 등록 모델 (정책 검사·파일 상태·벤치마크 포함)
 * POST : 모델 등록 (RegisterModelInput). 레이어 수 등은 GGUF 헤더에서 자동으로 채운다.
 *        출처·라이선스 정책 위반이면 403 POLICY_VIOLATION으로 거부.
 */
import { registerModelSchema } from "@/shared/schemas/admin";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    return ok(getContainer().modelService.list());
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request, { admin: true });
    const input = registerModelSchema.parse(await readJsonBody(request));
    return ok(await getContainer().modelAdminService.register(user, input), 201);
  });
}
