/**
 * /api/admin/plugins – 플러그인 목록·다시 검색 (관리자 전용) – [Phase 4]
 * =============================================================================
 * GET  : 마지막으로 검색한 플러그인 목록 (상태·Tool·무결성 해시)
 * POST : plugins/ 폴더를 다시 읽는다. 승인 후 파일이 바뀐 플러그인은 "변경됨"이 되어 사용이 멈춘다.
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    const { pluginService, configService } = getContainer();
    const { plugins } = configService.get();
    return ok({
      enabled: plugins.enabled,
      dir: configService.getPaths().pluginsDir,
      allowedHosts: plugins.allowedHosts,
      plugins: pluginService.list(),
    });
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    return ok(getContainer().pluginService.scan());
  });
}
