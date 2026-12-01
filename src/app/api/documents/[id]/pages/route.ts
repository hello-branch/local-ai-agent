/**
 * GET /api/documents/:id/pages – 페이지 목록 (OCR 검토 화면)
 * =============================================================================
 * ?review=1 이면 "검토 필요" 페이지만 돌려준다.
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const { id } = await params;
    const reviewOnly = new URL(request.url).searchParams.get("review") === "1";
    return ok(getContainer().documentService.getPages(user, id, reviewOnly));
  });
}
