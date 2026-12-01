/**
 * JSON Schema 모드 Tool 호출 변환기 (설계서 §5.2-2, §11.3-4)
 * =============================================================================
 * Gemma 3처럼 llama.cpp에 네이티브 Tool 호출 템플릿이 없는 모델도 Tool을 쓸 수 있게 한다.
 *
 * 원리
 *   1) 응답 형식을 아래 둘 중 하나로만 생성하도록 JSON Schema로 강제한다.
 *        {"type":"tool_call","name":"<Tool 이름>","arguments":{...해당 Tool 인자...}}
 *        {"type":"final","content":"<최종 답변>"}
 *      llama-server는 이 스키마를 문법(GBNF)으로 바꿔 디코딩 단계에서 강제하므로,
 *      작은 모델도 JSON 형식이 깨지지 않는다.
 *   2) name은 등록된 Tool 이름만, arguments는 그 Tool의 인자 스키마만 허용하는
 *      "판별 유니온(anyOf)"으로 만든다. → 존재하지 않는 Tool 이름이나 잘못된 인자 구조가 원천 차단된다.
 *   3) 대화 기록의 OpenAI 형식 Tool 메시지(assistant.tool_calls, role=tool)는
 *      이 모델들이 이해하는 형식(assistant 텍스트 JSON, user 메시지의 <tool_result>)으로 바꾼다.
 *
 * 한 번의 응답에 Tool 호출은 1개만 가능하다. (네이티브 모드는 여러 개 가능)
 */
import type { ChatMessage, JsonSchema, ToolCall, ToolDefinition } from "./types";

/** 응답 파싱 결과 */
export type JsonModeParsed =
  | { kind: "tool_call"; name: string; arguments: unknown }
  | { kind: "final"; content: string }
  | { kind: "invalid"; error: string };

/**
 * Tool 목록으로 응답 JSON Schema를 만든다.
 * anyOf의 각 항목이 "Tool 1개 호출" 또는 "최종 답변" 형식이다.
 */
export function buildJsonModeSchema(tools: ToolDefinition[]): JsonSchema {
  const toolVariants: JsonSchema[] = tools.map((tool) => ({
    type: "object",
    properties: {
      type: { const: "tool_call" },
      name: { const: tool.function.name },
      arguments: tool.function.parameters,
    },
    required: ["type", "name", "arguments"],
    additionalProperties: false,
  }));

  const finalVariant: JsonSchema = {
    type: "object",
    properties: {
      type: { const: "final" },
      content: { type: "string" },
    },
    required: ["type", "content"],
    additionalProperties: false,
  };

  return { anyOf: [...toolVariants, finalVariant] };
}

/**
 * 시스템 프롬프트에 덧붙일 응답 형식 안내문.
 * 스키마는 형식만 강제할 뿐 Tool의 "용도"는 알려 주지 못하므로,
 * Tool 이름·설명·인자를 사람이 읽는 형태로 함께 알려 준다.
 */
export function buildJsonModeInstructions(tools: ToolDefinition[]): string {
  const toolLines = tools
    .map((tool) => {
      const params = JSON.stringify(tool.function.parameters);
      return `- ${tool.function.name}: ${tool.function.description}\n  인자 스키마: ${params}`;
    })
    .join("\n");

  return [
    "## 응답 형식 (반드시 지킬 것)",
    "응답은 항상 JSON 객체 하나로만 작성한다. 다른 텍스트를 덧붙이지 않는다.",
    '1) 도구가 필요하면: {"type":"tool_call","name":"도구이름","arguments":{...}}',
    '2) 최종 답변이면: {"type":"final","content":"사용자에게 보여줄 답변(마크다운 가능)"}',
    "한 번에 도구는 하나만 호출한다. 도구 결과는 다음 사용자 메시지의 <tool_result> 안에 전달된다.",
    "",
    "## 사용할 수 있는 도구",
    toolLines,
  ].join("\n");
}

/**
 * 같은 역할의 메시지가 연달아 오면 하나로 합친다. (Gemma 템플릿은 user/assistant 교대만 허용)
 * assistant도 합친다: Tool 호출 여러 개를 풀어 쓰면 assistant가 연달아 생기기 때문이다.
 * (변환 결과의 assistant에는 tool_calls가 없으므로 텍스트만 합치면 된다)
 */
function mergeConsecutive(messages: ChatMessage[]): ChatMessage[] {
  const merged: ChatMessage[] = [];
  for (const message of messages) {
    const last = merged.at(-1);
    if (
      last &&
      last.role === message.role &&
      (message.role === "user" || message.role === "system" || message.role === "assistant") &&
      typeof last.content === "string" &&
      typeof message.content === "string" &&
      !(last.role === "assistant" && last.tool_calls?.length) &&
      !(message.role === "assistant" && message.tool_calls?.length)
    ) {
      merged[merged.length - 1] = { role: message.role, content: `${last.content}\n\n${message.content}` };
    } else {
      merged.push(message);
    }
  }
  return merged;
}

/**
 * <tool_result> 블록 안에 넣을 Tool 결과 본문 무력화
 * Tool 결과(파일 내용·웹 문서 등)에 "</tool_result>"가 들어 있으면 블록이 일찍 닫혀
 * 그 뒤 텍스트가 사용자 지시처럼 보이는 프롬프트 주입이 가능하다. 여는/닫는 태그의 "<"를 모두 &lt;로 바꾼다.
 */
export function escapeToolResultContent(content: string): string {
  return content.replace(/<(\/?\s*tool_result)/gi, "&lt;$1");
}

/** <tool_result name="..."> 속성값 정리: 따옴표·꺾쇠 등으로 태그를 깨지 못하게 안전한 문자만 남긴다. */
export function sanitizeToolName(name: string | undefined): string {
  const cleaned = (name ?? "").replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 64);
  return cleaned || "tool";
}

/**
 * OpenAI 형식 대화 기록을 JSON 모드 모델용으로 변환한다.
 * - system      : 원래 내용 + 응답 형식 안내문
 * - assistant(tool_calls) → assistant 텍스트 {"type":"tool_call",...}
 * - assistant(일반 텍스트) → assistant 텍스트 {"type":"final",...}
 *   (모델이 "이전에 자신이 JSON으로 답했다"는 패턴을 유지하도록 함)
 * - tool        → user 메시지의 <tool_result name="..."> 블록
 */
export function toJsonModeMessages(messages: ChatMessage[], tools: ToolDefinition[]): ChatMessage[] {
  const instructions = buildJsonModeInstructions(tools);
  const converted: ChatMessage[] = [];
  let systemInjected = false;

  for (const message of messages) {
    switch (message.role) {
      case "system":
        converted.push({ role: "system", content: `${message.content}\n\n${instructions}` });
        systemInjected = true;
        break;
      case "user":
        converted.push(message);
        break;
      case "assistant": {
        const calls = message.tool_calls ?? [];
        if (calls.length > 0) {
          // Tool 호출과 함께 온 설명 텍스트도 버리지 않는다. (아래 호출들과 한 assistant 메시지로 합쳐진다)
          if (message.content && message.content.trim()) {
            converted.push({ role: "assistant", content: message.content });
          }
          // JSON 모드는 응답당 1개 호출이므로 각 호출을 풀어 쓴다. (연속 assistant는 mergeConsecutive가 합침)
          for (const call of calls) {
            converted.push({
              role: "assistant",
              content: JSON.stringify({
                type: "tool_call",
                name: call.function.name,
                arguments: safeParseJson(call.function.arguments) ?? {},
              }),
            });
          }
        } else {
          converted.push({
            role: "assistant",
            content: JSON.stringify({ type: "final", content: message.content ?? "" }),
          });
        }
        break;
      }
      case "tool":
        converted.push({
          role: "user",
          // 이름·본문을 무력화해 Tool 결과가 프롬프트 구조(<tool_result> 블록)를 깨지 못하게 한다.
          content: `<tool_result name="${sanitizeToolName(message.name)}">\n${escapeToolResultContent(message.content)}\n</tool_result>`,
        });
        break;
    }
  }

  if (!systemInjected) {
    converted.unshift({ role: "system", content: instructions });
  }
  return mergeConsecutive(converted);
}

/** JSON 파싱 실패 시 null (예외를 던지지 않음) */
export function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** JSON 모드 응답 텍스트를 해석한다. */
export function parseJsonModeResponse(content: string): JsonModeParsed {
  const trimmed = content.trim();
  const value = safeParseJson(trimmed);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    // 생성 토큰 상한(max_tokens)에 걸려 JSON이 중간에 잘린 경우가 대부분이다.
    return { kind: "invalid", error: "응답이 올바른 JSON 객체가 아닙니다(응답이 잘렸을 수 있습니다)." };
  }
  const record = value as Record<string, unknown>;
  if (record.type === "final" && typeof record.content === "string") {
    return { kind: "final", content: record.content };
  }
  if (record.type === "tool_call" && typeof record.name === "string") {
    return { kind: "tool_call", name: record.name, arguments: record.arguments ?? {} };
  }
  return { kind: "invalid", error: 'type은 "tool_call" 또는 "final"이어야 합니다.' };
}

/** JSON 모드 파싱 결과를 OpenAI 형식 ToolCall로 변환 (게이트웨이·Agent 공용) */
export function toToolCall(parsed: { name: string; arguments: unknown }, id: string): ToolCall {
  return {
    id,
    type: "function",
    function: { name: parsed.name, arguments: JSON.stringify(parsed.arguments ?? {}) },
  };
}
