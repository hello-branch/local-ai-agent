/**
 * BenchmarkService – 로드된 모델의 스모크 테스트·속도 측정 (설계서 §10.3-5, §12) – [Phase 3]
 * =============================================================================
 * 한국어 Tool 호출 3건 + 생성 속도 1건을 실행해 모델 목록에 저장한다.
 * 모델 비교와 기본 모델 확정(설계서 §12: Tool 정확도 85% 이상, 품질 모드 7 tok/s 이상)의 근거가 된다.
 *
 *   ① "1,234,000원의 12%" → calculator
 *   ② "오늘 무슨 요일"     → get_current_time
 *   ③ "취업규칙 연차 이월"  → search_documents
 *   ④ 한국어 설명 생성     → 토큰/초
 *
 * - 지금 로드된 채팅 모델만 측정할 수 있다(다른 모델은 [모델 전환] 후 측정).
 * - 대기열에서 background 우선순위로 실행해 사용자 요청을 밀어내지 않는다.
 * - 네이티브 / JSON Schema 모드를 모델 설정에 맞춰 시험한다.
 */
import type { ModelBenchmark } from "@/shared/schemas/admin";
import type { AuthUser } from "@/shared/schemas/auth";
import { AppError, errorMessage } from "../errors";
import { buildJsonModeSchema, parseJsonModeResponse, safeParseJson, toJsonModeMessages } from "../llm/json-tool-adapter";
import type { ChatMessage } from "../llm/types";
import type { LlmProvider } from "../providers/llm-provider";
import type { InferenceQueue } from "../queue/inference-queue";
import type { AuditRepository } from "../repositories/audit-repository";
import { ALL_TOOLS } from "../tools/registry";
import type { ConfigService } from "./config-service";
import type { ModelService } from "./model-service";
import type { RuntimeReadiness } from "./agent-service";
import type { ToolService } from "./tool-service";

const CASES = [
  { name: "계산", prompt: "1,234,000원의 12%는 얼마인지 계산해 줘.", expect: "calculator" },
  { name: "날짜", prompt: "오늘이 무슨 요일인지 알려 줘.", expect: "get_current_time" },
  { name: "문서 검색", prompt: "취업규칙에서 연차휴가 이월 규정을 찾아 줘.", expect: "search_documents" },
] as const;

const SYSTEM = "당신은 업무 보조 AI다. 필요하면 주어진 도구를 호출한다. 한국어로 답한다.";

export class BenchmarkService {
  /** 동시에 하나만 실행 */
  private running = false;

  constructor(
    private readonly configService: ConfigService,
    private readonly modelService: ModelService,
    private readonly runtime: RuntimeReadiness,
    private readonly toolService: ToolService,
    private readonly provider: LlmProvider,
    private readonly queue: InferenceQueue,
    private readonly audit: AuditRepository,
  ) {}

  async run(actor: AuthUser, modelId: string): Promise<ModelBenchmark> {
    const model = await this.runtime.ensureReady();
    if (model.id !== modelId) {
      throw new AppError("CONFLICT", `지금 로드된 모델(${model.displayName})만 측정할 수 있습니다. 해당 모델로 전환한 뒤 다시 실행하세요.`);
    }
    if (this.running) throw new AppError("CONFLICT", "이미 벤치마크가 실행 중입니다.");
    this.running = true;
    // running=true 직후부터 try로 감싼다. 대기열 시간 초과(QUEUE_TIMEOUT) 등으로 슬롯을 얻지 못해도
    // finally에서 running을 풀어야 재시작 없이 다시 측정할 수 있다.
    try {
      const config = this.configService.get();
      const tools = this.toolService.toDefinitions(
        ["calculator", "get_current_time", "search_documents"].map((name) => ALL_TOOLS.get(name)!),
      );
      const jsonMode = model.toolCallMode === "json_schema";
      const signal = AbortSignal.timeout(config.llm.requestTimeoutSec * 1_000 * (CASES.length + 1));
      const ticket = await this.queue.acquire(signal, config.queue.maxWaitSec * 1_000, undefined, {
        userId: actor.id,
        priority: "background",
      });
      try {
        return await this.measure(actor, modelId, ticket.slotId, tools, jsonMode, signal);
      } finally {
        ticket.release();
      }
    } finally {
      this.running = false;
    }
  }

  /** 슬롯을 얻은 뒤 사례별 측정·저장 */
  private async measure(
    actor: AuthUser,
    modelId: string,
    slotId: number,
    tools: ReturnType<ToolService["toDefinitions"]>,
    jsonMode: boolean,
    signal: AbortSignal,
  ): Promise<ModelBenchmark> {
    const cases: ModelBenchmark["cases"] = [];
    for (const testCase of CASES) {
      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM },
        { role: "user", content: testCase.prompt },
      ];
      try {
        const result = await this.provider.chat({
          messages: jsonMode ? toJsonModeMessages(messages, tools) : messages,
          ...(jsonMode ? { jsonSchema: buildJsonModeSchema(tools) } : { tools }),
          maxTokens: 256,
          temperature: 0,
          slotId,
          signal,
        });
        let called: string | null = null;
        let argsValid = false;
        if (jsonMode) {
          const parsed = parseJsonModeResponse(result.content);
          if (parsed.kind === "tool_call") {
            called = parsed.name;
            argsValid = typeof parsed.arguments === "object" && parsed.arguments !== null;
          }
        } else if (result.toolCalls[0]) {
          called = result.toolCalls[0].function.name;
          argsValid = safeParseJson(result.toolCalls[0].function.arguments) !== null;
        }
        const ok = called === testCase.expect && argsValid;
        cases.push({ name: testCase.name, ok, detail: called ? `${called}${argsValid ? "" : " (인자 JSON 오류)"}` : "도구를 호출하지 않음" });
      } catch (error) {
        cases.push({ name: testCase.name, ok: false, detail: `오류: ${errorMessage(error)}` });
      }
    }

    // 생성 속도: llama-server timings가 있으면 그 값, 없으면 생성 토큰 ÷ 경과 시간
    let tokensPerSec: number | null = null;
    try {
      const started = Date.now();
      const result = await this.provider.chat({
        messages: [
          { role: "system", content: "한국어로 답한다." },
          { role: "user", content: "인공지능이 사내 업무에 주는 도움을 세 문단으로 자세히 설명해 줘." },
        ],
        maxTokens: 200,
        temperature: 0.2,
        slotId,
        signal,
      });
      const seconds = (Date.now() - started) / 1000;
      tokensPerSec = result.tokensPerSec ?? (seconds > 0 ? Math.round((result.usage.completionTokens / seconds) * 10) / 10 : null);
      cases.push({ name: "생성 속도", ok: true, detail: `${tokensPerSec ?? "?"} tok/s` });
    } catch (error) {
      cases.push({ name: "생성 속도", ok: false, detail: `오류: ${errorMessage(error)}` });
    }

    const toolCases = cases.filter((c) => c.name !== "생성 속도");
    const benchmark: ModelBenchmark = {
      testedAt: new Date().toISOString(),
      tokensPerSec,
      toolAccuracy: toolCases.filter((c) => c.ok).length / toolCases.length,
      cases,
    };
    this.modelService.store.setBenchmark(modelId, benchmark);
    this.audit.add({ userId: actor.id, kind: "admin", action: "model.benchmark", target: modelId, ok: true, detail: benchmark });
    return benchmark;
  }
}
