/**
 * POST /api/auth/password – 본인 비밀번호 변경 – [Phase 3]
 * =============================================================================
 * 본문: { "currentPassword": "...", "newPassword": "...", "newPasswordConfirm": "..." }
 * 변경하면 다른 기기의 세션은 모두 끊기고, 지금 브라우저에는 새 세션 쿠키를 준다.
 */
import { changePasswordSchema } from "@/shared/schemas/auth";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser, sessionCookie } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user, ip } = requireUser(request);
    const { currentPassword, newPassword } = changePasswordSchema.parse(await readJsonBody(request));
    const { authService, configService } = getContainer();
    const token = await authService.changePassword(user.id, currentPassword, newPassword, ip);
    const response = ok({ changed: true });
    response.headers.append("Set-Cookie", sessionCookie(token, configService.get().users.sessionHours * 3600));
    return response;
  });
}
