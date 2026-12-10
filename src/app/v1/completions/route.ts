/**
 * POST /v1/completions – IDE 코드 자동완성(FIM) API (설계서 §11.3) – [Phase 4]
 * =============================================================================
 * VS Code·IntelliJ 확장(Continue의 탭 자동완성, ProxyAI 코드 완성)이 이 주소로 요청한다.
 *   { "model": "local/completion", "prompt": "<커서 앞 코드>", "suffix": "<커서 뒤 코드>", "max_tokens": 64 }
 *
 * - 자동완성이 켜져 있을 때만 동작한다(completion.enabled). 꺼져 있으면 404.
 * - API 키에 models:completion 권한이 있어야 한다.
 * - 서버가 준비 중이거나 대기열이 바쁘면(0.5초 초과) 빈 결과를 바로 돌려준다(늦은 자동완성은 쓸모 없음).
 *   이때 응답 헤더 X-Completion-Skipped에 이유(starting / busy)를 적는다.
 * - stream: true면 SSE로 결과 1개 + [DONE]을 보낸다(자동완성은 짧아 한 번에 보내도 충분).
 * - 오류는 OpenAI 오류 형식으로 응답한다.
 */
import { randomUUID } from "node:crypto";
import { getContainer } from "@/server/container";
import { AppError } from "@/server/errors";
import { completionRequestSchema } from "@/server/gateway/openai-schemas";
import { clientKeyOf } from "@/server/http/client-key";
import { openAiErrorResponse } from "@/server/http/openai-error";
import { COMPLETION_MODEL } from "@/server/services/gateway-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const startedAt = Date.now();
  try {
    const { gatewayService, completionService, usageService, configService } = getContainer();
    // 자동완성은 키 입력마다 요청하므로 채팅과 별도의 분당 요청 수 상한(completion.maxRequestsPerMinute)으로 센다.
    const principal = gatewayService.authorize(request.headers.get("authorization"), clientKeyOf(request), "completion");
    gatewayService.requireScope(principal, "models:completion");
    usageService.assertWithinQuota(principal.user);

    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      throw new AppError("VALIDATION_ERROR", "요청 본문이 올바른 JSON이 아닙니다.");
    }
    const body = completionRequestSchema.parse(raw);

    const result = await completionService.complete(
      {
        prompt: body.prompt,
        suffix: body.suffix,
        ...(body.max_tokens !== undefined ? { maxTokens: body.max_tokens } : {}),
        ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
        ...(body.stop ? { stop: body.stop } : {}),
      },
      request.signal,
    );

    // 사용량 기록 (빈 결과는 0토큰)
    gatewayService.record(principal, {
      endpoint: "/v1/completions",
      requestedModel: body.model,
      actualModel: configService.get().completion.modelId,
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
      durationMs: Date.now() - startedAt,
      status: 200,
    });

    const id = `cmpl-${randomUUID().slice(0, 12)}`;
    const created = Math.floor(Date.now() / 1000);
    const choice = { index: 0, text: result.text, logprobs: null, finish_reason: result.finishReason };
    const headers: Record<string, string> = { "X-Model-Id": COMPLETION_MODEL };
    if (result.skipped) headers["X-Completion-Skipped"] = result.skipped;

    if (body.stream) {
      const chunk = { id, object: "text_completion", created, model: COMPLETION_MODEL, choices: [choice] };
      const sse = `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
      return new Response(sse, {
        status: 200,
        headers: { ...headers, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
      });
    }
    return Response.json(
      {
        id,
        object: "text_completion",
        created,
        model: COMPLETION_MODEL,
        choices: [choice],
        usage: {
          prompt_tokens: result.promptTokens,
          completion_tokens: result.completionTokens,
          total_tokens: result.promptTokens + result.completionTokens,
        },
      },
      { headers },
    );
  } catch (error) {
    return openAiErrorResponse(error);
  }
}
