/**
 * 품질 평가 문항 형식·불러오기·채점 (설계서 §12) – [Phase 4]
 * =============================================================================
 * 평가 세트는 eval/ 폴더의 JSONL 파일이다(한 줄 = 문항 1개).
 *   eval/tool-ko.jsonl  : Tool 선택 정확도·인자 유효율
 *   eval/rag-ko.jsonl   : 문서 질의 정답 포함률·인용·근거 없을 때 거부
 *   eval/data-ko.jsonl  : 데이터 질의 수치 정답률
 *   eval/fixtures/docs  : rag 세트용 문서 (평가할 때 임시 컬렉션으로 색인)
 *   eval/fixtures/data  : data 세트용 파일 (평가할 때 작업 폴더의 _eval/ 로 복사)
 *
 * 문항 형식 (모든 항목은 선택, question만 필수)
 *   {
 *     "id": "rag-01", "question": "질문", "mode": "docs",
 *     "expectTool": ["search_documents"],      첫 Tool 호출이 이 중 하나여야 함 (Tool 선택 정확도)
 *     "expectToolUsed": ["query_data"],        순서와 상관없이 이 중 하나를 한 번 이상 호출해야 함
 *                                              (데이터 질의처럼 "구조 확인 → 질의" 여러 단계가 정상인 경우)
 *     "expectNoTool": true,                     Tool을 쓰지 않고 답해야 함
 *     "expectAnswerAny": ["15일"],              답변에 이 중 하나 이상 포함
 *     "expectAnswerAll": ["지역", "매출액"],     답변에 모두 포함
 *     "expectCitation": true,                   답변에 문서 출처 [n] 표기가 있어야 함
 *     "expectRefusal": true                     문서에 없는 내용 → "찾을 수 없다"는 취지로 답해야 함
 *   }
 * 정답 비교는 대소문자·공백·천 단위 쉼표를 무시한다("28,296,000" = "28296000").
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { agentModeSchema, type AgentMode } from "@/shared/schemas/agent";
import type { EvalSetName } from "@/shared/schemas/admin";

export const evalCaseSchema = z.object({
  id: z.string().min(1).max(100),
  question: z.string().min(1).max(4_000),
  mode: agentModeSchema.optional(),
  expectTool: z.array(z.string()).min(1).optional(),
  expectToolUsed: z.array(z.string()).min(1).optional(),
  expectNoTool: z.boolean().optional(),
  expectAnswerAny: z.array(z.string().min(1)).min(1).optional(),
  expectAnswerAll: z.array(z.string().min(1)).min(1).optional(),
  expectCitation: z.boolean().optional(),
  expectRefusal: z.boolean().optional(),
});
export type EvalCase = z.infer<typeof evalCaseSchema>;

/** 세트별 파일 이름과 기본 업무 모드 */
export const EVAL_SET_FILES: Record<EvalSetName, { file: string; mode: AgentMode }> = {
  tool: { file: "tool-ko.jsonl", mode: "general" },
  rag: { file: "rag-ko.jsonl", mode: "docs" },
  data: { file: "data-ko.jsonl", mode: "data" },
};

/** JSONL 불러오기. 형식 오류 줄은 줄 번호와 함께 오류를 던진다. */
export function loadEvalCases(evalDir: string, set: EvalSetName): EvalCase[] {
  const file = path.join(evalDir, EVAL_SET_FILES[set].file);
  if (!fs.existsSync(file)) return [];
  const cases: EvalCase[] = [];
  const ids = new Set<string>();
  fs.readFileSync(file, "utf8")
    .split(/\r?\n/)
    .forEach((line, index) => {
      const text = line.trim();
      if (!text || text.startsWith("//")) return;
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`${path.basename(file)} ${index + 1}번째 줄: JSON 형식이 아닙니다.`);
      }
      const parsed = evalCaseSchema.safeParse(json);
      if (!parsed.success) {
        throw new Error(`${path.basename(file)} ${index + 1}번째 줄: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
      }
      if (ids.has(parsed.data.id)) throw new Error(`${path.basename(file)} ${index + 1}번째 줄: 문항 ID가 중복됩니다(${parsed.data.id}).`);
      ids.add(parsed.data.id);
      cases.push(parsed.data);
    });
  return cases;
}

/** 비교용 정규화: 소문자, 공백 제거, 천 단위 쉼표 제거 */
export function normalizeAnswer(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/(\d),(?=\d{3})/g, "$1")
    .replace(/\s+/g, "");
}

/** 근거가 없을 때의 답변으로 보는 표현 */
const REFUSAL_PATTERNS = [
  "찾을수없",
  "찾지못",
  "나와있지않",
  "확인되지않",
  "확인할수없",
  "정보가없",
  "언급되어있지않",
  "포함되어있지않",
  "알수없",
  "없습니다",
  "규정되어있지않",
  "명시되어있지않",
];

/** 실행 결과 (채점 입력) */
export interface EvalOutcome {
  /** 호출 순서대로의 Tool 이름과 성공 여부, 인자 오류 여부 */
  tools: { name: string; ok: boolean; invalidArgs: boolean }[];
  answer: string;
  citations: number;
  stopReason: string | null;
  error: string | null;
}

/** 채점 결과: 항목별 판정(해당 없으면 null)과 종합 통과 여부 */
export interface EvalScore {
  scores: Record<string, boolean | null>;
  passed: boolean;
}

/** 문항 1개 채점 */
export function scoreCase(testCase: EvalCase, outcome: EvalOutcome): EvalScore {
  const answer = normalizeAnswer(outcome.answer);
  const has = (keyword: string) => answer.includes(normalizeAnswer(keyword));
  const firstTool = outcome.tools[0]?.name ?? null;

  const scores: Record<string, boolean | null> = {
    // 실행이 정상 종료되었는지 (상한 도달·오류는 실패)
    completed: outcome.stopReason === "completed",
    toolSelection: testCase.expectTool
      ? firstTool !== null && testCase.expectTool.includes(firstTool)
      : testCase.expectNoTool
        ? outcome.tools.length === 0
        : null,
    toolUsed: testCase.expectToolUsed ? outcome.tools.some((t) => testCase.expectToolUsed!.includes(t.name) && t.ok) : null,
    // 인자 유효율: Tool을 호출했다면 인자 검증 오류가 한 번도 없어야 함
    argsValid: outcome.tools.length > 0 ? outcome.tools.every((t) => !t.invalidArgs) : null,
    answerAny: testCase.expectAnswerAny ? testCase.expectAnswerAny.some(has) : null,
    answerAll: testCase.expectAnswerAll ? testCase.expectAnswerAll.every(has) : null,
    citation: testCase.expectCitation ? outcome.citations > 0 : null,
    refusal: testCase.expectRefusal ? REFUSAL_PATTERNS.some((p) => answer.includes(p)) : null,
  };
  const passed = Object.values(scores).every((v) => v === null || v === true);
  return { scores, passed };
}
