/**
 * LLM 메시지·Tool 타입 (OpenAI Chat Completions 호환)
 * =============================================================================
 * llama-server는 OpenAI 호환 API를 제공하므로, 내부 메시지 형식도 OpenAI 형식을 그대로 쓴다.
 * → IDE 게이트웨이에서 받은 요청을 거의 변환 없이 전달할 수 있다.
 */

/** JSON Schema 객체 (Zod → JSON Schema 변환 결과). 구조가 자유로우므로 unknown 값의 레코드로 표현 */
export type JsonSchema = Record<string, unknown>;

/** 모델이 요청한 Tool 호출 1건 */
export interface ToolCall {
  /** 호출 ID. tool 결과 메시지가 이 ID로 호출과 짝을 이룬다. */
  id: string;
  type: "function";
  function: {
    name: string;
    /** 인자 JSON 문자열 (모델이 생성한 원문, 파싱 전) */
    arguments: string;
  };
}

/** 대화 메시지 */
export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; name?: string; content: string };

/** 모델에 전달하는 Tool 정의 (OpenAI 형식) */
export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: JsonSchema;
  };
}

/** 토큰 사용량 */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  /** llama-server가 사용량을 알려 주지 않아 직접 추정한 값인지 여부 */
  estimated: boolean;
}

/** LLM 호출 결과 (스트리밍을 모두 받은 뒤의 최종 결과) */
export interface ChatResult {
  /** 모델이 생성한 텍스트 (Tool 호출만 있으면 빈 문자열) */
  content: string;
  /** 네이티브 Tool 호출 목록 */
  toolCalls: ToolCall[];
  /** 종료 사유 (stop, length, tool_calls 등) */
  finishReason: string | null;
  usage: TokenUsage;
  /** 생성 속도(토큰/초). llama-server timings에서 얻는다. 없으면 null */
  tokensPerSec: number | null;
}
