/**
 * PUT /api/documents/:id/pages/:pageNo – OCR 검토 결과 저장
 * =============================================================================
 * 본문: { "text": "수정한 페이지 텍스트" }
 * 저장하면 해당 페이지는 "검토 완료(manual)"가 되고, 문서는 청킹부터 다시 색인된다.
 */
import { z } from "zod";
import { updatePageSchema } from "@/shared/schemas/document";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PUT(request: Request, { params }: { params: Promise<{ id: string; pageNo: string }> }): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const { id, pageNo } = await params;
    const page = z.coerce.number().int().min(1).parse(pageNo);
    const { text } = updatePageSchema.parse(await readJsonBody(request));
    getContainer().documentService.updatePage(user, id, page, text);
    return ok({ updated: page });
  });
}
