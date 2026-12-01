/**
 * /api/admin/users – 사용자 관리 (관리자 전용) – [Phase 3]
 * =============================================================================
 * GET  : 사용자 목록 (+ 오늘 토큰 사용량·한도)
 * POST : { "username": "kim", "displayName": "김철수", "password": "...", "role": "user", "dailyTokenQuota": null }
 */
import { createUserSchema } from "@/shared/schemas/auth";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    const { userService, usageService } = getContainer();
    return ok(userService.list().map((user) => ({ ...user, usageToday: usageService.today(user.id) })));
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request, { admin: true });
    const input = createUserSchema.parse(await readJsonBody(request));
    return ok(await getContainer().userService.create(user, input), 201);
  });
}
