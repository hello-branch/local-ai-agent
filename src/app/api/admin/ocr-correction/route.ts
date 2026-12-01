/**
 * /api/admin/ocr-correction – OCR VLM 보정 (관리자 전용, 설계서 §7.4) – [Phase 4]
 * =============================================================================
 * GET  : 상태 (켜짐 여부, 불가 사유, 대기·후보·자동 채택·실패 페이지 수, 마지막 실행)
 * POST : 지금 한 회차 실행 (채팅 유휴 조건 무시, 최대 ocr.vlm.maxPagesPerRound장)
 */
import { getContainer } from "@/server/container";
import { AppError } from "@/server/errors";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    return ok(getContainer().ocrCorrectionService.getStatus());
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request, { admin: true });
    const { ocrCorrectionService, auditRepository } = getContainer();
    const reason = ocrCorrectionService.unavailableReason();
    if (reason) throw new AppError("CONFLICT", reason);
    const processed = await ocrCorrectionService.runOnce(true);
    auditRepository.add({ userId: user.id, kind: "admin", action: "ocr.vlm.run", ok: true, detail: { processed } });
    return ok({ processed, status: ocrCorrectionService.getStatus() });
  });
}
