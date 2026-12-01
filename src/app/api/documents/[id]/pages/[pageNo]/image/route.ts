/**
 * GET /api/documents/:id/pages/:pageNo/image – 페이지 원본 이미지 (PNG)
 * =============================================================================
 * OCR 검토 화면에서 원본과 인식 결과를 나란히 비교할 때 쓴다. (PDF·이미지 문서만)
 * 실패하면 다른 API와 같은 JSON 오류 형식으로 응답한다.
 */
import { z } from "zod";
import { getContainer } from "@/server/container";
import { handleRoute } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string; pageNo: string }> }): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const { id, pageNo } = await params;
    const page = z.coerce.number().int().min(1).parse(pageNo);
    const png = await getContainer().documentService.renderPageImage(user, id, page);
    return new Response(new Uint8Array(png), {
      headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=300" },
    });
  });
}
