/**
 * PUT /api/admin/plugins/:id – 플러그인 사용/중지 (관리자 전용) – [Phase 4]
 * =============================================================================
 * 본문: { "enabled": true }
 * 사용으로 바꾸면 지금 파일의 무결성 해시로 승인한다. 이후 파일이 바뀌면 다시 승인해야 한다.
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";
import { updatePluginSchema } from "@/shared/schemas/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request, { admin: true });
    const { id } = await params;
    const input = updatePluginSchema.parse(await readJsonBody(request));
    return ok(getContainer().pluginService.setEnabled(user, id, input.enabled));
  });
}
