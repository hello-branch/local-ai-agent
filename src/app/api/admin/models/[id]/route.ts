/**
 * /api/admin/models/:id – 모델 수정·삭제 (관리자 전용) – [Phase 3]
 * =============================================================================
 * PATCH  : 표시 이름·개발사·라이선스·Tool 방식·사용 여부 등 수정 (정책 재검사)
 * DELETE : ?trash=1(기본)이면 파일을 data/models/trash/로 옮기고, 0이면 파일은 그대로 둔다.
 *          로드 중이거나 빠른/품질/임베딩 모델로 지정된 모델은 삭제할 수 없다.
 */
import { updateModelSchema } from "@/shared/schemas/admin";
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
    const input = updateModelSchema.parse(await readJsonBody(request));
    return ok(getContainer().modelAdminService.update(user, id, input));
  });
}

export async function DELETE(request: Request, { params }: Params): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request, { admin: true });
    const { id } = await params;
    const moveFileToTrash = new URL(request.url).searchParams.get("trash") !== "0";
    await getContainer().modelAdminService.delete(user, id, { moveFileToTrash });
    return ok({ deleted: id, moveFileToTrash });
  });
}
