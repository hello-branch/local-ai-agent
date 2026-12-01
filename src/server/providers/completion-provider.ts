/**
 * CompletionProvider – 코드 자동완성(FIM, Fill-In-the-Middle) 엔진 추상화 – [Phase 4]
 * =============================================================================
 * 커서 앞 코드(prefix)와 뒤 코드(suffix)를 주면 그 사이에 들어갈 코드를 생성한다.
 *
 * - LlamaCppCompletionProvider : llama-server의 /infill 엔드포인트 호출
 *     llama-server가 모델의 FIM 특수 토큰(<|fim_prefix|> 등)을 알아서 붙여 준다.
 *     그래서 FIM 토큰을 가진 모델(CodeGemma, Granite Code 등)만 쓸 수 있다.
 * - 테스트에서는 가짜 구현을 쓴다.
 */
import { AppError, errorMessage, isAbortError } from "../errors";
import { llamaRequestHeaders, type ApiKeyGetter } from "./llm-provider";

export interface InfillRequest {
  prefix: string;
  suffix: string;
  maxTokens: number;
  temperature: number;
  /** 이 문자열이 나오면 생성을 멈춘다 */
  stop: string[];
  /** llama-server 슬롯 번호 (KV 캐시 재사용) */
  slotId?: number;
}

export interface InfillResult {
  text: string;
  promptTokens: number;
  completionTokens: number;
  /** 생성 중단 사유: stop(정상) / length(최대 토큰) */
  finishReason: "stop" | "length";
}

export interface CompletionProvider {
  infill(request: InfillRequest, signal: AbortSignal): Promise<InfillResult>;
}

/** llama-server /infill 응답 (필요한 필드만) */
interface InfillResponse {
  content?: string;
  tokens_predicted?: number;
  tokens_evaluated?: number;
  stop_type?: string;
  stopped_limit?: boolean;
}

export class LlamaCppCompletionProvider implements CompletionProvider {
  /**
   * @param getBaseUrl 자동완성 서버 주소 (설정 변경 반영을 위해 함수로 받음)
   * @param getApiKey  자동완성 서버 API 키 (실행마다 바뀌므로 요청 시점에 읽는다. 외부 서버면 null)
   */
  constructor(
    private readonly getBaseUrl: () => string,
    private readonly getApiKey: ApiKeyGetter = () => null,
  ) {}

  async infill(request: InfillRequest, signal: AbortSignal): Promise<InfillResult> {
    let response: Response;
    try {
      response = await fetch(`${this.getBaseUrl()}/infill`, {
        method: "POST",
        headers: llamaRequestHeaders(this.getApiKey),
        body: JSON.stringify({
          input_prefix: request.prefix,
          input_suffix: request.suffix,
          n_predict: request.maxTokens,
          temperature: request.temperature,
          stop: request.stop,
          // 같은 파일을 연달아 편집하면 앞부분이 같으므로 KV 캐시를 재사용한다.
          cache_prompt: true,
          ...(request.slotId !== undefined ? { id_slot: request.slotId } : {}),
        }),
        signal,
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new AppError("RUNTIME_UNAVAILABLE", `자동완성 서버에 연결할 수 없습니다(${this.getBaseUrl()}): ${errorMessage(error)}`);
    }
    if (!response.ok) {
      throw new AppError("UPSTREAM_ERROR", `자동완성 서버 오류(HTTP ${response.status}): ${(await response.text()).slice(0, 300)}`);
    }
    const body = (await response.json()) as InfillResponse;
    return {
      text: body.content ?? "",
      promptTokens: body.tokens_evaluated ?? 0,
      completionTokens: body.tokens_predicted ?? 0,
      finishReason: body.stopped_limit || body.stop_type === "limit" ? "length" : "stop",
    };
  }
}
