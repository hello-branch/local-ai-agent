/**
 * POST /api/auth/logout – 로그아웃 – [Phase 3]
 * =============================================================================
 * 서버의 세션을 지우고 브라우저 쿠키도 삭제한다.
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { clearSessionCookie, clientIpOf, sessionTokenOf } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    getContainer().authService.logout(sessionTokenOf(request.headers.get("cookie")), clientIpOf(request.headers));
    const response = ok({ loggedOut: true });
    response.headers.append("Set-Cookie", clearSessionCookie());
    return response;
  });
}
