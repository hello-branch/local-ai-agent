/**
 * /api/workspace/folders – 작업 폴더 탐색·새 폴더 만들기
 * =============================================================================
 * Controller 계층: 요청 검증 → WorkspaceService 호출 → 일관된 ApiResponse로 응답.
 *
 *   GET  /api/workspace/folders?path=보고서/2026  → WorkspaceFolderListing
 *   POST /api/workspace/folders { "parent": "보고서", "name": "2026" } → WorkspaceFolder (201)
 *
 * 경로는 로그인 사용자의 작업 폴더 기준 상대 경로이며, 작업 폴더 밖은 거부된다.
 */
import { createFolderRequestSchema, listFoldersQuerySchema } from "@/shared/schemas/workspace";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const query = listFoldersQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
    return ok(getContainer().workspaceService.listFolders(user, query.path));
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const body = createFolderRequestSchema.parse(await readJsonBody(request));
    return ok(getContainer().workspaceService.createFolder(user, body), 201);
  });
}
