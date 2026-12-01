/**
 * DELETE /api/collections/:id – 컬렉션 삭제 (소유자·관리자)
 * =============================================================================
 * 컬렉션에 속한 문서·페이지·청크(DB, CASCADE)와 보관 원본 파일을 함께 지운다.
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return handleRoute(async () => {
    const { user, ip } = requireUser(request);
    const { id } = await params;
    const { documentService, auditRepository } = getContainer();
    await documentService.deleteCollection(user, id);
    auditRepository.add({ userId: user.id, kind: "admin", action: "collection.delete", target: id, ok: true, ip });
    return ok({ deleted: id });
  });
}
