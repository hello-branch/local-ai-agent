/**
 * 컨텍스트 창 관리 – 프롬프트가 모델 컨텍스트를 넘지 않게 줄이기
 * =============================================================================
 * Agent는 반복할수록 Tool 결과가 쌓여 프롬프트가 길어진다.
 * 8K 컨텍스트에서는 몇 번만 파일을 읽어도 넘칠 수 있으므로, LLM 호출 전에 크기를 추정해
 * 예산(contextSize × contextSafetyRatio)을 넘으면 아래 순서로 줄인다.
 *
 *   1) 오래된 Tool 결과 본문을 "[생략]" 안내로 바꾼다. (가장 최근 Tool 결과 2개는 유지)
 *   2) 그래도 넘으면 이번 질문 이전의 오래된 대화(사용자·답변)를 앞에서부터 뺀다.
 *   시스템 프롬프트와 이번 질문, 최근 Tool 결과는 항상 남긴다.
 *
 * [Phase 4] 이 단계 앞에서 context-compressor.ts가 먼저 LLM 요약을 시도한다(설계서 §5.3).
 * 요약이 꺼져 있거나 실패했거나 요약 후에도 넘칠 때 이 파일의 생략·제거가 마지막 안전장치로 동작한다.
 */
import { estimatePromptTokens } from "../llm/token-estimate";
import type { ChatMessage, ToolDefinition } from "../llm/types";

const OMITTED_TOOL_RESULT = "[컨텍스트 절약을 위해 이전 도구 결과를 생략했습니다. 필요하면 다시 조회하세요.]";
/** 항상 원문을 유지할 최근 Tool 결과 수 */
const KEEP_RECENT_TOOL_RESULTS = 2;

export interface FitResult {
  messages: ChatMessage[];
  /** 줄인 항목이 있는지 */
  trimmed: boolean;
  /** 줄인 뒤 추정 토큰 수 */
  estimatedTokens: number;
}

/**
 * @param system    시스템 메시지 (항상 유지)
 * @param history   이번 질문 이전의 대화 기록 (오래된 것부터)
 * @param current   이번 질문 + 이번 실행에서 쌓인 assistant/tool 메시지
 * @param budget    허용 프롬프트 토큰 수
 */
export function fitToContext(
  system: ChatMessage,
  history: ChatMessage[],
  current: ChatMessage[],
  tools: ToolDefinition[],
  budget: number,
): FitResult {
  let trimmed = false;
  let hist = [...history];
  const work = [...current];
  const estimate = () => estimatePromptTokens([system, ...hist, ...work], tools);

  if (estimate() <= budget) {
    return { messages: [system, ...hist, ...work], trimmed, estimatedTokens: estimate() };
  }

  // 1) 오래된 Tool 결과 생략
  const toolIndexes = work.map((m, i) => (m.role === "tool" ? i : -1)).filter((i) => i >= 0);
  const replaceable = toolIndexes.slice(0, Math.max(0, toolIndexes.length - KEEP_RECENT_TOOL_RESULTS));
  for (const index of replaceable) {
    const message = work[index];
    if (message?.role === "tool" && message.content !== OMITTED_TOOL_RESULT) {
      work[index] = { ...message, content: OMITTED_TOOL_RESULT };
      trimmed = true;
      if (estimate() <= budget) break;
    }
  }

  // 2) 오래된 대화 기록 제거
  while (estimate() > budget && hist.length > 0) {
    hist = hist.slice(1);
    trimmed = true;
  }

  return { messages: [system, ...hist, ...work], trimmed, estimatedTokens: estimate() };
}
