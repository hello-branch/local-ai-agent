/**
 * GET /v1/models – IDE용 OpenAI 호환 모델 목록 (설계서 §11.3)
 * =============================================================================
 * IDE 확장이 연결 테스트나 모델 선택 목록을 만들 때 호출한다.
 * 응답: { "object": "list", "data": [{ "id": "local/quality", "object": "model", ... }] }
 */
import { getContainer } from "@/server/container";
import { openAiErrorResponse } from "@/server/http/openai-error";
import { clientKeyOf } from "@/server/http/client-key";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  try {
    const { gatewayService } = getContainer();
    // [Phase 3] API 키 확인 (목록 조회는 권한 범위와 관계없이 허용)
    gatewayService.authorize(request.headers.get("authorization"), clientKeyOf(request));
    return Response.json(gatewayService.listModels());
  } catch (error) {
    return openAiErrorResponse(error);
  }
}
