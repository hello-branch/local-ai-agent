/**
 * POST /api/auth/setup – 최초 관리자 비밀번호 설정 – [Phase 3]
 * =============================================================================
 * 비밀번호가 있는 관리자가 아직 없을 때, 서버 PC(127.0.0.1)에서만 한 번 할 수 있다.
 * 본문: { "displayName": "홍길동", "password": "...", "passwordConfirm": "..." }
 * 성공하면 바로 로그인된다.
 */
import { setupSchema } from "@/shared/schemas/auth";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { clientIpOf, sessionCookie } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { displayName, password } = setupSchema.parse(await readJsonBody(request));
    const { authService, configService } = getContainer();
    const { token, user } = await authService.setupAdmin(displayName, password, clientIpOf(request.headers));
    const response = ok(user);
    response.headers.append("Set-Cookie", sessionCookie(token, configService.get().users.sessionHours * 3600));
    return response;
  });
}
