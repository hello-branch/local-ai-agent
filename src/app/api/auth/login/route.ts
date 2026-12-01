/**
 * POST /api/auth/login – 로그인 (다중 사용자 모드) – [Phase 3]
 * =============================================================================
 * 본문: { "username": "kim", "password": "..." }
 * 성공하면 세션 쿠키(HttpOnly·SameSite=Strict)를 설정하고 사용자 정보를 돌려준다.
 * 실패 메시지는 "사용자 이름 또는 비밀번호가 올바르지 않습니다"로 통일한다(계정 존재 여부 숨김).
 */
import { loginSchema } from "@/shared/schemas/auth";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { clientIpOf, sessionCookie } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { username, password } = loginSchema.parse(await readJsonBody(request));
    const { authService, configService } = getContainer();
    const { token, user } = await authService.login(username, password, clientIpOf(request.headers));
    const response = ok(user);
    response.headers.append("Set-Cookie", sessionCookie(token, configService.get().users.sessionHours * 3600));
    return response;
  });
}
