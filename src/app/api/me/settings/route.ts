/**
 * /api/me/settings – 내 기본 실행 제한 (설정 계층 4단계) – [Phase 3]
 * =============================================================================
 * GET : 저장된 개인 기본값
 * PUT : { "maxIterations": 6, ... } 저장. 관리자 정책 상한을 넘거나 잠긴 항목이면 400
 * 채팅 요청에 실행 제한을 따로 주지 않으면 이 값이 쓰인다.
 */
import { userSettingsSchema } from "@/shared/schemas/admin";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    return ok(getContainer().policyService.getUserSettings(user.id));
  });
}

export async function PUT(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const input = userSettingsSchema.parse(await readJsonBody(request));
    return ok(getContainer().policyService.setUserSettings(user, input));
  });
}
