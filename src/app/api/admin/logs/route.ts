/**
 * DELETE /api/admin/logs – 감사 로그·실행 기록 삭제·초기화 (관리자 전용)
 * =============================================================================
 * 본문: { "target": "audit" | "runs" | "all", "olderThanDays"?: 30 }
 *   - olderThanDays를 주면 그보다 오래된 기록만, 생략하면 전부 지운다.
 * 응답: { auditLogs: 지운 감사 로그 수, runs: 지운 실행 기록 수 }
 * 삭제 사실은 감사 로그(kind=admin, action=logs.purge)에 남는다.
 */
import { logPurgeSchema } from "@/shared/schemas/admin";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user, ip } = requireUser(request, { admin: true });
    const input = logPurgeSchema.parse(await readJsonBody(request));
    return ok(getContainer().auditRepository.purge(input, { userId: user.id, ip }));
  });
}
