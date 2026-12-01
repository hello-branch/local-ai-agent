/**
 * GET /api/runs – Agent 실행 기록 – [Phase 3]
 * =============================================================================
 * ?userId=… &before=<시작 시각 ISO> &limit=50
 * 관리자는 전체(또는 userId 지정), 일반 사용자는 본인 기록만 볼 수 있다.
 */
import { z } from "zod";
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const querySchema = z.object({
  userId: z.string().optional(),
  before: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const query = querySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
    const userId = user.role === "admin" ? query.userId : user.id;
    return ok(
      getContainer().auditRepository.listRuns({
        limit: query.limit,
        ...(userId ? { userId } : {}),
        ...(query.before ? { before: query.before } : {}),
      }),
    );
  });
}
