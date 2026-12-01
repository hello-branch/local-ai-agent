/**
 * POST /api/collections/:id/reindex – 컬렉션 전체 재색인 (소유자·관리자)
 * =============================================================================
 * 임베딩 모델을 바꾼 뒤 사용한다. OCR을 다시 하지 않고 저장된 페이지로 청킹·임베딩만 다시 한다.
 * 페이지가 없는 문서(파싱 실패 등)는 파싱부터 다시 하고, 처리 중인 문서는 건너뛴다(문서 재처리와 같은 규칙).
 * 응답: { queued: 컬렉션 ID, documents: 대기열에 넣은 문서 수, skipped: 처리 중이라 건너뛴 문서 수 }
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const { id } = await params;
    const { queued, skipped } = getContainer().documentService.reindexCollection(user, id);
    return ok({ queued: id, documents: queued, skipped });
  });
}
