/**
 * 토큰 수 추정
 * =============================================================================
 * 정확한 토큰 수는 모델 토크나이저마다 다르므로, 서버 쪽에서는 "보수적인 추정치"만 쓴다.
 * 사용처
 *   - 컨텍스트 초과 방지: 프롬프트가 contextSize를 넘기 전에 오래된 Tool 결과를 줄인다.
 *   - 게이트웨이 입력 토큰 상한(gateway.maxPromptTokens) 사전 검사
 *   - llama-server가 usage를 주지 않을 때의 대체값
 *
 * 추정 규칙 (실측 기반 근사치)
 *   - 한글·한자·일본어 문자: 문자당 약 1토큰 (Llama 3 계열은 1~1.5, Gemma는 0.6~1)
 *   - 그 밖의 문자(영문·숫자·기호·공백): 약 3.5자당 1토큰
 *   - 메시지마다 역할 표시 등 템플릿 오버헤드 약 6토큰
 * 실제보다 조금 크게 추정해 컨텍스트 초과 오류를 예방하는 쪽으로 맞췄다.
 */
import type { ChatMessage, ToolDefinition } from "./types";

/** CJK(한글 음절·자모, 한자, 가나) 문자 판별 정규식 */
const CJK_PATTERN = /[ᄀ-ᇿ㄰-㆏가-힯぀-ヿ一-鿿]/g;

/** 문자열 1개의 토큰 수 추정 */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  const cjkCount = text.match(CJK_PATTERN)?.length ?? 0;
  const otherCount = text.length - cjkCount;
  return Math.ceil(cjkCount * 1.1 + otherCount / 3.5);
}

/** 메시지 1건의 토큰 수 추정 (Tool 호출 인자 포함) */
export function estimateMessageTokens(message: ChatMessage): number {
  const MESSAGE_OVERHEAD = 6;
  let total = MESSAGE_OVERHEAD;
  if (message.content) total += estimateTextTokens(message.content);
  if (message.role === "assistant" && message.tool_calls) {
    for (const call of message.tool_calls) {
      total += estimateTextTokens(call.function.name) + estimateTextTokens(call.function.arguments) + 4;
    }
  }
  return total;
}

/** 메시지 목록 + Tool 정의 전체의 프롬프트 토큰 수 추정 */
export function estimatePromptTokens(messages: ChatMessage[], tools: ToolDefinition[] = []): number {
  const messageTokens = messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  // Tool 정의는 템플릿에 JSON으로 들어가므로 JSON 문자열 길이로 추정한다.
  const toolTokens = tools.length > 0 ? estimateTextTokens(JSON.stringify(tools)) : 0;
  return messageTokens + toolTokens;
}
