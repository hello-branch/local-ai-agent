/**
 * LlamaCppProvider – llama.cpp llama-server 연동 구현
 * =============================================================================
 * llama-server의 OpenAI 호환 엔드포인트(/v1/chat/completions)를 호출한다.
 *
 * llama-server 전용 확장 파라미터
 *   - cache_prompt: true → 이전 요청과 겹치는 프롬프트 앞부분의 KV 캐시를 재사용
 *                           (Agent는 매 반복마다 같은 시스템 프롬프트·대화를 다시 보내므로 효과가 큼)
 *   - id_slot             → 특정 슬롯 지정 (캐시 재사용률 향상)
 *   - response_format     → { type: "json_schema", json_schema: { schema } } 로 출력 형식 강제
 *
 * 응답은 항상 스트리밍(stream: true)으로 받는다.
 *   - 웹 UI에 생성 중인 답변을 실시간으로 보여 줄 수 있고
 *   - 사용자가 중지하면 연결을 끊어 llama-server의 생성도 즉시 멈춘다.
 */
import { parseSseStream } from "@/shared/sse-parser";
import { AppError, errorMessage, isAbortError } from "../errors";
import { estimatePromptTokens, estimateTextTokens } from "../llm/token-estimate";
import type { ChatResult, ToolCall } from "../llm/types";
import { llamaRequestHeaders, type ApiKeyGetter, type ChatRequest, type LlmProvider } from "./llm-provider";

/** 스트리밍 청크의 delta.tool_calls 항목 (조각 단위로 도착) */
interface ToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/** 스트리밍 청크 형식 중 이 코드가 사용하는 필드만 정의 */
interface StreamChunk {
  choices?: {
    delta?: { content?: string | null; tool_calls?: ToolCallDelta[] };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  /** llama-server 전용 성능 정보 */
  timings?: { predicted_per_second?: number };
}

/** llama-server 오류 응답에서 메시지를 꺼낸다. */
async function readUpstreamError(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error?.message) return parsed.error.message;
  } catch {
    // JSON이 아니면 원문 사용
  }
  return text.slice(0, 500) || `HTTP ${response.status}`;
}

export class LlamaCppProvider implements LlmProvider {
  /**
   * @param getBaseUrl llama-server 주소를 돌려주는 함수.
   *                   런타임 재시작으로 주소가 바뀔 수 있어 값 대신 함수를 받는다.
   * @param getApiKey  llama-server API 키를 돌려주는 함수. 앱이 띄운 서버는 실행마다 키가 바뀌므로
   *                   요청 시점에 읽는다. 외부 서버 모드면 null(인증 헤더 없음).
   *                   /health는 llama-server가 인증 없이 허용하므로 health()에는 붙이지 않는다.
   */
  constructor(
    private readonly getBaseUrl: () => string,
    private readonly getApiKey: ApiKeyGetter = () => null,
  ) {}

  async chat(request: ChatRequest, onDelta?: (text: string) => void): Promise<ChatResult> {
    const body: Record<string, unknown> = {
      // llama-server는 로드된 모델 1개만 쓰므로 model 값은 무시된다. (식별용 문자열)
      model: "local",
      messages: request.messages,
      stream: true,
      // 스트림 마지막 청크에 토큰 사용량을 포함하도록 요청
      stream_options: { include_usage: true },
      max_tokens: request.maxTokens,
      temperature: request.temperature,
      cache_prompt: true,
    };
    if (request.slotId !== undefined) body.id_slot = request.slotId;
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools;
      body.tool_choice = "auto";
    }
    if (request.jsonSchema) {
      body.response_format = { type: "json_schema", json_schema: { name: "response", schema: request.jsonSchema } };
    }

    let response: Response;
    try {
      response = await this.forwardChatCompletion(body, request.signal);
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new AppError(
        "RUNTIME_UNAVAILABLE",
        `llama-server에 연결할 수 없습니다(${this.getBaseUrl()}): ${errorMessage(error)}`,
      );
    }
    if (!response.ok || !response.body) {
      const message = await readUpstreamError(response);
      throw new AppError("UPSTREAM_ERROR", `llama-server 오류(HTTP ${response.status}): ${message}`);
    }

    // ---- 스트리밍 응답 조립 ---------------------------------------------------
    let content = "";
    let finishReason: string | null = null;
    let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
    let tokensPerSec: number | null = null;
    // Tool 호출은 index별로 이름·인자 조각이 나뉘어 도착하므로 모아서 합친다.
    const toolCallParts = new Map<number, { id: string; name: string; arguments: string }>();

    for await (const message of parseSseStream(response.body)) {
      if (message.data === "[DONE]") break;
      let chunk: StreamChunk;
      try {
        chunk = JSON.parse(message.data) as StreamChunk;
      } catch {
        continue; // 알 수 없는 형식의 줄은 건너뜀
      }

      const choice = chunk.choices?.[0];
      const delta = choice?.delta;
      if (delta?.content) {
        content += delta.content;
        onDelta?.(delta.content);
      }
      for (const part of delta?.tool_calls ?? []) {
        const index = part.index ?? 0;
        const current = toolCallParts.get(index) ?? { id: "", name: "", arguments: "" };
        if (part.id) current.id = part.id;
        if (part.function?.name) current.name += part.function.name;
        if (part.function?.arguments) current.arguments += part.function.arguments;
        toolCallParts.set(index, current);
      }
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (chunk.usage) usage = chunk.usage;
      if (chunk.timings?.predicted_per_second) tokensPerSec = chunk.timings.predicted_per_second;
    }

    const toolCalls: ToolCall[] = [...toolCallParts.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, part]) => part.name.length > 0)
      .map(([index, part]) => ({
        id: part.id || `call_${index}_${Date.now()}`,
        type: "function",
        function: { name: part.name, arguments: part.arguments || "{}" },
      }));

    // usage가 없으면 추정값을 쓴다. (토큰 상한 계산이 멈추지 않도록)
    const hasUsage = typeof usage?.prompt_tokens === "number" && typeof usage?.completion_tokens === "number";
    return {
      content,
      toolCalls,
      finishReason,
      usage: hasUsage
        ? { promptTokens: usage!.prompt_tokens!, completionTokens: usage!.completion_tokens!, estimated: false }
        : {
            promptTokens: estimatePromptTokens(request.messages, request.tools),
            completionTokens:
              estimateTextTokens(content) +
              toolCalls.reduce((sum, c) => sum + estimateTextTokens(c.function.arguments), 0),
            estimated: true,
          },
      tokensPerSec,
    };
  }

  async forwardChatCompletion(body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    return fetch(`${this.getBaseUrl()}/v1/chat/completions`, {
      method: "POST",
      headers: llamaRequestHeaders(this.getApiKey),
      body: JSON.stringify(body),
      signal,
    });
  }

  async health(signal?: AbortSignal): Promise<boolean> {
    try {
      // /health는 모델 로드 중이면 503, 준비되면 200을 반환한다.
      const response = await fetch(`${this.getBaseUrl()}/health`, {
        signal: signal ?? AbortSignal.timeout(3_000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}
