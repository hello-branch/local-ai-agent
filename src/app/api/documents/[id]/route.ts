/**
 * /api/documents/:id – 문서 상세·삭제
 * =============================================================================
 * GET    : 문서 정보 (상태, 페이지·OCR·검토 수)
 * DELETE : 문서 삭제 (처리 중이면 중단, 색인·원본 파일 함께 삭제)
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    return ok(getContainer().documentService.getDocument(user, (await params).id));
  });
}

export async function DELETE(request: Request, { params }: Params): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const { id } = await params;
    await getContainer().documentService.deleteDocument(user, id);
    return ok({ deleted: id });
  });
}
