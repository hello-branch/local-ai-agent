/**
 * /api/api-keys – 내 API 키 (IDE 게이트웨이·MCP용) – [Phase 3]
 * =============================================================================
 * GET  : 내 키 목록 (관리자는 ?all=1 로 전체)
 * POST : { "name": "노트북 VS Code", "scopes": ["models:chat","agent:docs"], "expiresInDays": 90 }
 *        → { key: "lak_…", info } 원문 키는 이 응답에서 한 번만 보여 준다.
 */
import { createApiKeySchema } from "@/shared/schemas/auth";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const all = new URL(request.url).searchParams.get("all") === "1";
    return ok(getContainer().apiKeyService.list(user, all));
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const input = createApiKeySchema.parse(await readJsonBody(request));
    return ok(getContainer().apiKeyService.create(user, input), 201);
  });
}
