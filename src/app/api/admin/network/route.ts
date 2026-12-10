/**
 * /api/admin/network – 접속 허용 PC (관리자 전용)
 * =============================================================================
 * GET : NetworkAccessInfo – 운영 모드, 이 PC 주소(자동 허용), 설정 파일 허용 목록, 등록 목록
 * PUT : [{ "address": "192.168.0.21", "label": "김철수 노트북" }, …] – 등록 목록 전체 저장
 *       운영 서버(npm start)가 몇 초 안에 다시 읽어 반영한다. (서버 재시작 불필요)
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    return ok(getContainer().networkAccessService.getInfo());
  });
}

export async function PUT(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user, ip } = requireUser(request, { admin: true });
    const { networkAccessService } = getContainer();
    networkAccessService.setClients(user, await readJsonBody(request), ip);
    return ok(networkAccessService.getInfo());
  });
}
