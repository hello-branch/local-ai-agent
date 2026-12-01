/**
 * /api/admin/eval – 품질 평가 (관리자 전용, 설계서 §12) – [Phase 4]
 * =============================================================================
 * GET    : 세트별 문항 수, 진행 중인 평가 ID, 최근 평가 실행 목록
 * POST   : 평가 시작 { "sets": ["tool", "rag", "data"], "limitPerSet": 5 } → 바로 응답하고 백그라운드 진행
 * DELETE : 진행 중인 평가 중지
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";
import { startEvalSchema } from "@/shared/schemas/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    const { evalService, runtimeService, configService } = getContainer();
    return ok({
      sets: evalService.availableSets(),
      runningId: evalService.runningId,
      runs: evalService.listRuns(20),
      activeModel: runtimeService.getActiveModel()?.displayName ?? null,
      evalDir: configService.getPaths().evalDir,
    });
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request, { admin: true });
    const input = startEvalSchema.parse(await readJsonBody(request));
    return ok(getContainer().evalService.start(user, input), 201);
  });
}

export async function DELETE(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request, { admin: true });
    getContainer().evalService.cancel(user);
    return ok({ cancelled: true });
  });
}
