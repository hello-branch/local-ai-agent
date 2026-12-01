/**
 * POST /api/agent/approvals – 승인 결정
 * =============================================================================
 * 채팅 화면의 승인 카드 버튼이 보낸다.
 *   { "approvalId": "...", "decision": "approve" | "approve_session" | "deny" }
 * Agent 실행은 이 결정을 받을 때까지 해당 Tool 앞에서 기다린다.
 * [Phase 3] 실행한 사용자 본인만 결정할 수 있다.
 */
import { approvalDecisionSchema } from "@/shared/schemas/approval";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const { approvalId, decision } = approvalDecisionSchema.parse(await readJsonBody(request));
    getContainer().approvalService.resolve(approvalId, decision, user.id);
    return ok({ approvalId, decision });
  });
}
