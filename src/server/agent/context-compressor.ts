/**
 * 컨텍스트 요약 압축 (설계서 §5.3) – [Phase 4]
 * =============================================================================
 * 8K 컨텍스트에서는 Agent가 파일·문서를 몇 번만 읽어도 프롬프트가 넘친다.
 * Phase 2까지는 오래된 Tool 결과를 "[생략]"으로 바꾸고 오래된 대화를 버렸다(context-window.ts).
 * 그러면 모델이 앞에서 읽은 내용을 잊어 같은 Tool을 다시 부르거나 근거 없이 답하게 된다.
 *
 * Phase 4에서는 프롬프트가 (컨텍스트 × context.triggerRatio)를 넘으면 LLM으로 요약해 남긴다.
 *
 *   ① 오래된 대화(최근 keepRecentTurns 턴 제외)  → "[이전 대화 요약]" 메시지 1쌍
 *   ② 오래된 Tool 결과(최근 keepRecentToolResults개 제외) → 결과마다 2~4문장 요약 + 참조 ID(R1, R2…)
 *      원문은 실행 안에 보관하고, 모델이 필요하면 recall_tool_result Tool로 다시 꺼내 볼 수 있다.
 *
 *   요약은 JSON Schema로 형식을 강제한 LLM 호출 1회로 만든다.
 *     { "conversation": "...", "results": [ { "ref": "R1", "summary": "..." }, ... ] }
 *   - 출처 번호 [n]·수치·파일 경로는 그대로 남기도록 지시한다(인용 검증이 계속 동작하도록).
 *   - 요약이 실패하거나 형식이 틀리면 아무것도 바꾸지 않는다 → 기존 방식(생략·제거)이 대신 동작한다.
 *
 * 이 파일은 "무엇을 요약할지 고르기 / 프롬프트 만들기 / 결과 적용"만 담당하는 순수 함수 모음이다.
 * 실제 LLM 호출(대기열·사용량 집계)은 AgentService가 한다.
 */
import { z } from "zod";
import { estimateMessageTokens, estimateTextTokens } from "../llm/token-estimate";
import type { ChatMessage, JsonSchema } from "../llm/types";
import { defineTool, type RegisteredTool } from "../tools/types";
import { ToolError } from "../tools/tool-error";

/** 요약된 Tool 결과 앞에 붙는 표시. 이미 요약된 결과는 다시 요약하지 않는다. */
export const COMPRESSED_PREFIX = "[요약된 도구 결과 ·";
/** 요약된 이전 대화 메시지 앞머리 */
export const HISTORY_SUMMARY_PREFIX = "[이전 대화 요약]";
/** 원문 조회 Tool 이름 */
export const RECALL_TOOL_NAME = "recall_tool_result";

/** 짧은 Tool 결과는 요약해도 줄어드는 양이 거의 없으므로 건너뛴다(토큰) */
const MIN_RESULT_TOKENS = 120;

export interface CompressionOptions {
  keepRecentToolResults: number;
  keepRecentTurns: number;
  summaryMaxTokens: number;
  minSavingsTokens: number;
}

/** 요약 대상 */
export interface CompressionPlan {
  /** 요약할 이전 대화 (오래된 것부터) */
  historyToSummarize: ChatMessage[];
  /** 그대로 남길 최근 대화 */
  keptHistory: ChatMessage[];
  /** 요약할 Tool 결과의 work 배열 위치와 참조 ID */
  toolTargets: { index: number; ref: string; name: string }[];
  /** 요약으로 줄어들 것으로 예상되는 토큰 수 */
  estimatedSavings: number;
}

/** 실행 1건 동안 보관하는 Tool 결과 원문 (참조 ID → 원문) */
export class ToolResultArchive {
  private readonly items = new Map<string, { name: string; content: string }>();
  private counter = 0;

  /** 새 참조 ID 발급 */
  nextRef(): string {
    this.counter += 1;
    return `R${this.counter}`;
  }

  put(ref: string, name: string, content: string): void {
    this.items.set(ref, { name, content });
  }

  get(ref: string): { name: string; content: string } | undefined {
    return this.items.get(ref.trim().toUpperCase());
  }

  get size(): number {
    return this.items.size;
  }
}

/**
 * 요약할 대상을 고른다. 줄일 것이 충분하지 않으면 null.
 * @param refs 참조 ID 발급기 (실제로 요약을 적용할 때만 원문이 보관된다)
 */
export function planCompression(
  history: ChatMessage[],
  work: ChatMessage[],
  options: CompressionOptions,
  refs: ToolResultArchive,
): CompressionPlan | null {
  // ① 대화: 최근 N턴(질문+답변 2개씩)은 남기고 앞부분을 요약한다.
  const keepCount = Math.min(history.length, options.keepRecentTurns * 2);
  const historyToSummarize = history.slice(0, history.length - keepCount);
  const keptHistory = history.slice(history.length - keepCount);
  // 요약할 대화가 이미 요약 메시지 1쌍뿐이면 다시 요약하지 않는다.
  const onlySummary =
    historyToSummarize.length <= 2 &&
    historyToSummarize.every((m) => m.role !== "user" || (m.content ?? "").startsWith(HISTORY_SUMMARY_PREFIX));
  const historyTargets = onlySummary ? [] : historyToSummarize;

  // ② Tool 결과: 최근 N개와 이미 요약·생략된 결과, 짧은 결과는 제외
  const toolIndexes = work.map((m, i) => (m.role === "tool" ? i : -1)).filter((i) => i >= 0);
  const candidates = toolIndexes.slice(0, Math.max(0, toolIndexes.length - options.keepRecentToolResults));
  const toolTargets: CompressionPlan["toolTargets"] = [];
  let toolTokens = 0;
  for (const index of candidates) {
    const message = work[index];
    if (message?.role !== "tool") continue;
    if (message.content.startsWith(COMPRESSED_PREFIX) || message.content.startsWith("[컨텍스트 절약")) continue;
    const tokens = estimateMessageTokens(message);
    if (tokens < MIN_RESULT_TOKENS) continue;
    toolTokens += tokens;
    toolTargets.push({ index, ref: "", name: message.name ?? "tool" });
  }

  const historyTokens = historyTargets.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  const total = historyTokens + toolTokens;
  // 요약 결과도 공간을 차지한다: 대략 입력의 30% 또는 요약 최대 토큰 중 작은 값
  const estimatedSavings = total - Math.min(options.summaryMaxTokens, Math.ceil(total * 0.3));
  if (estimatedSavings < options.minSavingsTokens) return null;

  for (const target of toolTargets) target.ref = refs.nextRef();
  return {
    historyToSummarize: historyTargets,
    keptHistory: historyTargets.length > 0 ? keptHistory : history,
    toolTargets,
    estimatedSavings,
  };
}

/** 요약 응답 JSON Schema (ref는 발급한 ID만 허용) */
export function compressionSchema(refs: string[]): JsonSchema {
  return {
    type: "object",
    properties: {
      conversation: { type: "string" },
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ref: refs.length > 0 ? { type: "string", enum: refs } : { type: "string" },
            summary: { type: "string" },
          },
          required: ["ref", "summary"],
        },
      },
    },
    required: ["conversation", "results"],
  };
}

/** 글자 수 제한 (요약 입력이 컨텍스트를 넘지 않게) */
function clip(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…(이하 ${text.length - maxChars}자 생략)`;
}

/** 대화 메시지 → 요약 입력용 텍스트 한 줄 */
function describeHistory(message: ChatMessage): string {
  const role = message.role === "user" ? "사용자" : message.role === "assistant" ? "Agent" : message.role;
  return `- ${role}: ${message.content ?? ""}`;
}

/**
 * 요약 요청 메시지 만들기
 * @param question     이번 질문 (무엇이 중요한지 판단 기준)
 * @param maxChars     항목(대화 1건·Tool 결과 1건)당 최대 글자 수
 * @param maxInputTokens 요약 입력 전체의 토큰 예산 (생략하면 제한 없음)
 */
export function buildCompressionMessages(
  plan: CompressionPlan,
  work: ChatMessage[],
  question: string,
  maxChars: number,
  maxInputTokens = Number.POSITIVE_INFINITY,
): ChatMessage[] {
  // [예산 분배] 항목이 많거나 길면 요약 입력 전체가 maxInputTokens를 넘지 않도록 항목당 글자 수를 줄인다.
  // (요약 입력이 컨텍스트를 넘어 요약 자체를 못 하는 일을 막는다)
  // 한글 1자 ≈ 1.1토큰으로 보수적으로 계산하고, 지시문·질문 몫(약 400토큰)을 뺀다.
  const items = plan.historyToSummarize.length + plan.toolTargets.length;
  if (Number.isFinite(maxInputTokens)) {
    maxChars = Math.min(maxChars, Math.max(200, Math.floor((maxInputTokens - 400) / 1.2 / Math.max(1, items))));
  }
  const parts: string[] = [`## 현재 질문\n${clip(question, 1_000)}`];
  if (plan.historyToSummarize.length > 0) {
    parts.push(`## 이전 대화\n${plan.historyToSummarize.map((m) => clip(describeHistory(m), maxChars)).join("\n")}`);
  }
  if (plan.toolTargets.length > 0) {
    parts.push(
      `## 도구 결과\n${plan.toolTargets
        .map((t) => `### ${t.ref} (${t.name})\n${clip(work[t.index]?.content ?? "", maxChars)}`)
        .join("\n\n")}`,
    );
  }
  parts.push(
    [
      "## 작성 규칙",
      "- conversation: 이전 대화의 핵심(사용자 요청, 결정 사항, 답변 요지)을 5문장 이내로. 이전 대화가 없으면 빈 문자열.",
      "- results: 위 도구 결과마다 ref와 2~4문장 요약. 현재 질문에 답하는 데 필요한 사실·수치·파일 경로·날짜를 남긴다.",
      "- 출처 번호 [1], [2] 같은 표기는 해당 문장 끝에 그대로 남긴다. 번호를 새로 만들거나 바꾸지 않는다.",
      "- 원문에 없는 내용을 추측해 넣지 않는다.",
    ].join("\n"),
  );
  return [
    {
      role: "system",
      content: "너는 AI Agent의 작업 기록을 압축하는 도우미다. 주어진 대화와 도구 결과를 한국어로 짧게 요약해 지정된 JSON 형식으로만 답한다.",
    },
    { role: "user", content: parts.join("\n\n") },
  ];
}

const compressionResultSchema = z.object({
  conversation: z.string().default(""),
  results: z.array(z.object({ ref: z.string(), summary: z.string() })).default([]),
});
export type CompressionResult = z.infer<typeof compressionResultSchema>;

/** 요약 응답 해석. 형식이 틀리면 null */
export function parseCompression(text: string): CompressionResult | null {
  // 모델이 ```json 코드 블록으로 감싸는 경우가 있어 첫 { ~ 마지막 } 만 꺼낸다.
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = compressionResultSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** 적용 결과 */
export interface AppliedCompression {
  history: ChatMessage[];
  work: ChatMessage[];
  /** 요약을 적용한 Tool 결과 수 */
  compressedResults: number;
  /** 대화를 요약했는지 */
  compressedHistory: boolean;
}

/**
 * 요약 결과 적용 (원본 배열은 바꾸지 않고 새 배열을 돌려준다)
 * - Tool 결과 원문은 archive에 보관하고, 메시지 내용은 "요약 + 참조 ID 안내"로 바꾼다.
 * - 요약이 비어 있는 항목은 원문을 그대로 둔다.
 * @param canRecall recall_tool_result Tool을 쓸 수 있는지 (Tool이 없는 실행이면 안내 문구를 뺀다)
 */
export function applyCompression(
  history: ChatMessage[],
  work: ChatMessage[],
  plan: CompressionPlan,
  result: CompressionResult,
  archive: ToolResultArchive,
  canRecall: boolean,
): AppliedCompression {
  let newHistory = history;
  let compressedHistory = false;
  if (plan.historyToSummarize.length > 0 && result.conversation.trim()) {
    newHistory = [
      { role: "user", content: `${HISTORY_SUMMARY_PREFIX}\n${result.conversation.trim()}` },
      { role: "assistant", content: "이전 대화 내용을 확인했습니다." },
      ...plan.keptHistory,
    ];
    compressedHistory = true;
  }

  const summaries = new Map(result.results.map((r) => [r.ref.trim().toUpperCase(), r.summary.trim()]));
  const newWork = [...work];
  let compressedResults = 0;
  for (const target of plan.toolTargets) {
    const summary = summaries.get(target.ref);
    const message = newWork[target.index];
    if (!summary || message?.role !== "tool") continue;
    // 요약이 원문보다 길면 의미가 없다.
    if (estimateTextTokens(summary) >= estimateMessageTokens(message)) continue;
    archive.put(target.ref, target.name, message.content);
    const hint = canRecall ? `\n(원문이 필요하면 ${RECALL_TOOL_NAME} 도구에 ref "${target.ref}"를 넣어 조회하세요.)` : "";
    newWork[target.index] = { ...message, content: `${COMPRESSED_PREFIX} ${target.ref}] ${summary}${hint}` };
    compressedResults += 1;
  }
  return { history: newHistory, work: newWork, compressedResults, compressedHistory };
}

/** 요약된 Tool 결과 원문을 다시 꺼내는 실행 전용 Tool */
export function createRecallTool(archive: ToolResultArchive): RegisteredTool {
  return defineTool({
    name: RECALL_TOOL_NAME,
    description:
      "컨텍스트 절약을 위해 요약된 이전 도구 결과의 원문을 다시 봅니다. 요약에 표시된 참조 ID(예: R1)를 넣으세요. 요약만으로 답하기 어려울 때만 사용합니다.",
    inputSchema: z.object({ ref: z.string().min(1).describe("요약된 도구 결과의 참조 ID (예: R1)") }),
    riskLevel: "safe",
    async execute({ ref }) {
      const item = archive.get(ref);
      if (!item) throw new ToolError("NOT_FOUND", `참조 ID ${ref}에 해당하는 원문이 없습니다.`);
      return `[${ref.toUpperCase()} 원문 · ${item.name}]\n${item.content}`;
    },
  });
}
