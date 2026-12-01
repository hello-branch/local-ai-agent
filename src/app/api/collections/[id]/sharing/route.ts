/**
 * PUT /api/collections/:id/sharing – 공유 컬렉션 읽기 권한 (관리자 전용) – [Phase 3]
 * =============================================================================
 * 본문: { "sharedWithAll": false, "grantedUserIds": ["사용자ID", ...] }
 *   sharedWithAll=true  → 모든 사용자 읽기
 *   sharedWithAll=false → grantedUserIds의 사용자만 읽기
 */
import { collectionSharingSchema } from "@/shared/schemas/document";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return handleRoute(async () => {
    const { user, ip } = requireUser(request, { admin: true });
    const { id } = await params;
    const input = collectionSharingSchema.parse(await readJsonBody(request));
    const { documentService, auditRepository } = getContainer();
    const result = documentService.setSharing(user, id, input);
    auditRepository.add({ userId: user.id, kind: "admin", action: "collection.sharing", target: result.name, ok: true, detail: input, ip });
    return ok(result);
  });
}
