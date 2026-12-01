/**
 * LlmProvider – 추론 엔진 추상화 인터페이스 (설계서 §2 원칙 2)
 * =============================================================================
 * Agent·게이트웨이는 이 인터페이스에만 의존하고, 실제 엔진(llama-server, Ollama 등)은 모른다.
 * → 엔진을 바꾸거나 테스트용 가짜 엔진을 끼우기 쉽다(의존성 주입).
 */
import type { ChatMessage, ChatResult, JsonSchema, ToolDefinition } from "../llm/types";

/** llama-server API 키를 돌려주는 함수 (없으면 null = 인증 없이 호출) */
export type ApiKeyGetter = () => string | null;

/**
 * llama-server 요청 헤더 (JSON + 키가 있으면 Authorization: Bearer)
 * 앱이 띄운 llama-server는 실행마다 무작위 --api-key를 받으므로, 요청 시점의 키를 매번 읽어 붙인다.
 * 외부 서버 모드(manageProcess=false)에서는 설정의 externalApiKey가 있으면 그 값을 쓴다.
 * (채팅·임베딩·자동완성 Provider 공용. 키 값은 로그에 남기지 않는다)
 */
export function llamaRequestHeaders(getApiKey: ApiKeyGetter): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const apiKey = getApiKey();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

/** LLM 호출 요청 */
export interface ChatRequest {
  messages: ChatMessage[];
  /** 네이티브 Tool 호출용 Tool 정의 (JSON 모드에서는 넣지 않음) */
  tools?: ToolDefinition[];
  /** 응답 형식 강제(JSON Schema 모드) */
  jsonSchema?: JsonSchema;
  /** 이번 응답의 최대 생성 토큰 */
  maxTokens: number;
  temperature: number;
  /**
   * llama-server 슬롯 번호. 같은 대화를 같은 슬롯에서 처리하면
   * 이전 프롬프트의 KV 캐시를 재사용해 프롬프트 처리 시간이 크게 줄어든다.
   */
  slotId?: number;
  /** 중단 신호 (사용자 중지, 시간 초과) */
  signal: AbortSignal;
}

export interface LlmProvider {
  /**
   * 채팅 완성 호출. 내부적으로 스트리밍으로 받으면서
   * 텍스트 조각이 도착할 때마다 onDelta를 호출하고, 끝나면 최종 결과를 돌려준다.
   */
  chat(request: ChatRequest, onDelta?: (text: string) => void): Promise<ChatResult>;

  /**
   * OpenAI 형식 요청 본문을 그대로 엔진에 전달하고 원본 응답을 돌려준다.
   * IDE 게이트웨이의 네이티브 모드 패스스루에 사용한다.
   */
  forwardChatCompletion(body: Record<string, unknown>, signal: AbortSignal): Promise<Response>;

  /** 엔진이 추론 가능한 상태인지 확인 */
  health(signal?: AbortSignal): Promise<boolean>;
}
