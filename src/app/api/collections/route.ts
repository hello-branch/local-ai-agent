/**
 * /api/collections – 문서 컬렉션 목록·생성
 * =============================================================================
 * GET  : 로그인 사용자가 읽을 수 있는 컬렉션 목록 (개인 + 공유, 쓰기 가능 여부 포함)
 * POST : { "name": "인사 규정", "description": "...", "shared": false } → 새 컬렉션
 *        shared=true(공유 컬렉션)는 관리자만 만들 수 있다.
 */
import { createCollectionSchema } from "@/shared/schemas/document";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    return ok(getContainer().documentService.listCollections(user));
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const input = createCollectionSchema.parse(await readJsonBody(request));
    return ok(getContainer().documentService.createCollection(user, input), 201);
  });
}
