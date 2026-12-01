/**
 * DELETE /api/api-keys/:id – API 키 폐기 – [Phase 3]
 * =============================================================================
 * 본인 키 또는 (관리자는) 모든 키를 폐기할 수 있다. 폐기된 키는 즉시 쓸 수 없다.
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const { id } = await params;
    getContainer().apiKeyService.revoke(user, id);
    return ok({ revoked: id });
  });
}
