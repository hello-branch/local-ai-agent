/**
 * /api/admin/users/:id – 사용자 수정·삭제 (관리자 전용) – [Phase 3]
 * =============================================================================
 * PATCH  : { displayName?, role?, disabled?, dailyTokenQuota?, password? }
 *          비활성화·비밀번호 재설정 시 해당 사용자의 세션이 모두 끊긴다.
 * DELETE : 사용자와 그 사용자의 개인 컬렉션(문서 포함)을 삭제. 자기 자신·마지막 관리자는 불가
 */
import { updateUserSchema } from "@/shared/schemas/auth";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Params): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request, { admin: true });
    const { id } = await params;
    const input = updateUserSchema.parse(await readJsonBody(request));
    return ok(await getContainer().userService.update(user, id, input));
  });
}

export async function DELETE(request: Request, { params }: Params): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request, { admin: true });
    const { id } = await params;
    await getContainer().userService.delete(user, id);
    return ok({ deleted: id });
  });
}
