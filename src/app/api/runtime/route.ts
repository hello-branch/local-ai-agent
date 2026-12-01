/**
 * /api/runtime – llama-server 상태 조회·시작·종료
 * =============================================================================
 * GET  : 런타임 상태(RuntimeStatus) – 화면 상단이 3초 간격으로 조회
 *        ?refreshHardware=1 이면 하드웨어를 다시 감지한다.
 * POST : { "action": "start", "mode": "fast" | "quality" } 또는 { "action": "stop" }
 *        시작은 백그라운드로 진행되므로 응답은 즉시 "starting" 상태를 돌려준다.
 *        [Phase 3] 모델 시작·종료는 관리자만 할 수 있다(다른 사용자의 실행에 영향).
 */
import { runtimeActionSchema } from "@/shared/schemas/runtime";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request);
    const { runtimeService, embeddingService } = getContainer();
    const refresh = new URL(request.url).searchParams.get("refreshHardware") === "1";
    // 하드웨어 정보는 처음 한 번만 감지(PowerShell·nvidia-smi 호출 비용) 후 캐시
    await runtimeService.getHardware(refresh);
    const [status, embedding] = await Promise.all([runtimeService.getStatus(), embeddingService.getStatus()]);
    // [Phase 2] 임베딩(문서 의미 검색) 서버 상태를 함께 보낸다.
    return ok({ ...status, embedding });
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user, ip } = requireUser(request, { admin: true });
    const action = runtimeActionSchema.parse(await readJsonBody(request));
    const { runtimeService, auditRepository } = getContainer();
    auditRepository.add({ userId: user.id, kind: "admin", action: `runtime.${action.action}`, target: "mode" in action ? (action.mode ?? null) : null, ok: true, ip });

    if (action.action === "start") {
      await runtimeService.start(action.mode);
    } else {
      await runtimeService.stop();
    }
    return ok(await runtimeService.getStatus());
  });
}
