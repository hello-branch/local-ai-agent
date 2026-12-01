/**
 * 승인 결정 요청 DTO
 * =============================================================================
 * POST /api/agent/approvals – 채팅 화면의 승인 카드 버튼이 보낸다.
 *   approve         : 이번만 허용
 *   approve_session : 이 채팅 세션 동안 같은 작업은 묻지 않고 허용
 *   deny            : 거부
 */
import { z } from "zod";

export const approvalDecisionSchema = z.object({
  approvalId: z.string().uuid(),
  decision: z.enum(["approve", "approve_session", "deny"]),
});
export type ApprovalDecisionRequest = z.infer<typeof approvalDecisionSchema>;
