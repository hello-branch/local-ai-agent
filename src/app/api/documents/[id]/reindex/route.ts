/**
 * POST /api/documents/:id/reindex – 문서 다시 처리
 * =============================================================================
 * 본문: { "reparse": true }  → 파싱·OCR부터 전부 다시 (OCR 엔진을 나중에 반입한 경우 등)
 *       { "reparse": false } → 저장된 페이지로 청킹·임베딩만 다시 (OCR 검토 수정 보존)
 */
import { z } from "zod";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({ reparse: z.boolean().default(false) });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const { id } = await params;
    const { reparse } = bodySchema.parse(await readJsonBody(request));
    getContainer().documentService.reindexDocument(user, id, reparse);
    return ok({ queued: id, reparse });
  });
}
