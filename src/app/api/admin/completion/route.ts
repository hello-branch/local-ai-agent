/**
 * /api/admin/completion – 코드 자동완성 서버 (관리자 전용, 설계서 §11.4) – [Phase 4]
 * =============================================================================
 * GET  : 상태 (켜짐 여부, 실행 상태, 모델, 주소, 마지막 오류)
 * POST : { "action": "start" } 또는 { "action": "stop" }
 *        켜고 끄는 설정 자체(completion.enabled)는 config/agent.config.jsonc에서 바꾼다.
 */
import { z } from "zod";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const actionSchema = z.object({ action: z.enum(["start", "stop"]) });

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    return ok(await getContainer().completionService.getStatus());
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request, { admin: true });
    const { action } = actionSchema.parse(await readJsonBody(request));
    const { completionService, auditRepository } = getContainer();
    if (action === "start") await completionService.start();
    else await completionService.stop();
    auditRepository.add({ userId: user.id, kind: "admin", action: `completion.${action}`, ok: true });
    return ok(await completionService.getStatus());
  });
}
