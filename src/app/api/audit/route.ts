/**
 * GET /api/audit – 감사 로그 (설계서 §6.1 "감사 로그 열람: 관리자 전체 / 사용자 본인") – [Phase 3]
 * =============================================================================
 * ?kind=tool|approval|admin|auth &userId=… &before=<id> &limit=50
 * 일반 사용자는 userId와 관계없이 본인 기록만 볼 수 있다.
 */
import { auditQuerySchema } from "@/shared/schemas/admin";
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const query = auditQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
    const userId = user.role === "admin" ? query.userId : user.id;
    return ok(
      getContainer().auditRepository.list({
        limit: query.limit,
        ...(query.kind ? { kind: query.kind } : {}),
        ...(userId ? { userId } : {}),
        ...(query.before ? { before: query.before } : {}),
      }),
    );
  });
}
