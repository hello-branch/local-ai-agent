/**
 * POST /v1/chat/completions – IDE용 OpenAI 호환 채팅 API (설계서 §11.2 ①)
 * =============================================================================
 * VS Code·IntelliJ 확장(Continue, ProxyAI 등)이 이 주소로 요청한다.
 *   apiBase: http://127.0.0.1:3000/v1
 *   model  : local/quality (또는 local/fast)
 *
 * 스트리밍(stream: true)과 일반 응답을 모두 지원하며, Tool 호출(tools)도 그대로 전달한다.
 * 오류는 OpenAI 오류 형식으로 응답한다.
 */
import { getContainer } from "@/server/container";
import { chatCompletionRequestSchema } from "@/server/gateway/openai-schemas";
import { clientKeyOf } from "@/server/http/client-key";
import { openAiErrorResponse } from "@/server/http/openai-error";
import { AppError } from "@/server/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  try {
    const { gatewayService } = getContainer();
    // [Phase 3] API 키 → 사용자·권한 범위 (모델별 범위 검사·한도·사용량 기록은 GatewayService에서)
    const principal = gatewayService.authorize(request.headers.get("authorization"), clientKeyOf(request));

    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      throw new AppError("VALIDATION_ERROR", "요청 본문이 올바른 JSON이 아닙니다.");
    }
    const body = chatCompletionRequestSchema.parse(raw);

    // IDE가 요청을 취소하면(연결 종료) llama-server 생성도 중단한다.
    const result = await gatewayService.chatCompletions(body, request.signal, principal);
    return new Response(result.body, { status: result.status, headers: result.headers });
  } catch (error) {
    return openAiErrorResponse(error);
  }
}
