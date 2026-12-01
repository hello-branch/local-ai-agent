/**
 * GET /api/auth/me – 현재 로그인 상태 – [Phase 3]
 * =============================================================================
 * 로그인 화면이 상태를 판단하는 데 쓴다. 로그인하지 않았어도 401이 아니라 user: null을 돌려준다.
 *   { mode, user, needsSetup, isLocal }
 *   - needsSetup : 비밀번호가 있는 관리자가 없음 → 최초 관리자 설정이 필요
 *   - isLocal    : 서버 PC(127.0.0.1)에서 접속했는지 (최초 설정은 이 PC에서만 가능)
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { clientIpOf, sessionTokenOf } from "@/server/http/auth";
import { isLoopback } from "@/server/services/auth-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { authService, configService } = getContainer();
    const ip = clientIpOf(request.headers);
    return ok({
      mode: configService.get().mode,
      user: authService.authenticate(sessionTokenOf(request.headers.get("cookie")), ip),
      needsSetup: authService.needsSetup(),
      isLocal: isLoopback(ip),
    });
  });
}
