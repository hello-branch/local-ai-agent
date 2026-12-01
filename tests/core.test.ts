/**
 * 핵심 구성요소 단위 테스트
 * =============================================================================
 * - 설정 파일(config/*.jsonc)이 스키마를 통과하는지 (배포 전 설정 오류 조기 발견)
 * - 모델 정책 검사 (중국 모델·파생 모델·라이선스 차단)
 * - JSON Schema 모드 변환기
 * - RunGuard, LoopDetector, InferenceQueue
 * - SSE 파서, 토큰 추정, 컨텍스트 축소, GPU 레이어 계산, llama-server 인자
 */
import { describe, expect, it } from "vitest";
import { fitToContext } from "@/server/agent/context-window";
import { LoopDetector } from "@/server/agent/loop-detector";
import { RunGuard } from "@/server/agent/run-guard";
import {
  buildJsonModeSchema,
  parseJsonModeResponse,
  toJsonModeMessages,
} from "@/server/llm/json-tool-adapter";
import { estimateTextTokens } from "@/server/llm/token-estimate";
import { ModelPolicyChecker } from "@/server/policy/model-policy-checker";
import { InferenceQueue } from "@/server/queue/inference-queue";
import { FileConfigRepository, InMemoryConfigRepository } from "@/server/repositories/config-repository";
import { FileModelRepository } from "@/server/repositories/model-repository";
import { buildLlamaServerArgs } from "@/server/runtime/llama-server-args";
import { planGpuLayers } from "@/server/runtime/memory-planner";
import { ConfigService } from "@/server/services/config-service";
import { agentConfigSchema } from "@/shared/schemas/config";
import { parseSseStream } from "@/shared/sse-parser";
import { testModel } from "./helpers";

describe("설정 파일", () => {
  it("config/agent.config.jsonc와 models.jsonc가 스키마를 통과한다", () => {
    const config = new FileConfigRepository("config/agent.config.jsonc").load();
    expect(config.agent.maxIterations).toBe(10);
    const models = new FileModelRepository("config/models.jsonc").findAll();
    expect(models.length).toBeGreaterThan(0);
    // 설정에 지정된 빠른/품질 모드 모델이 목록에 있어야 한다.
    const ids = models.map((m) => m.id);
    expect(ids).toContain(config.llm.fastModelId);
    expect(ids).toContain(config.llm.qualityModelId);
  });

  it("등록된 기본 모델은 모두 정책을 통과한다", () => {
    const config = new FileConfigRepository("config/agent.config.jsonc").load();
    const checker = new ModelPolicyChecker(config.modelPolicy);
    for (const model of new FileModelRepository("config/models.jsonc").findAll()) {
      expect(checker.check(model), model.id).toEqual({ passed: true, violations: [] });
    }
  });

  it("빈 설정에도 모든 기본값이 채워진다", () => {
    const config = agentConfigSchema.parse({});
    expect(config.runtime.kvCacheType).toBe("q8_0");
    expect(config.gateway.maxRequestsPerMinute).toBe(30);
  });

  it("요청 상한은 설정값 이하로 잘린다", () => {
    const service = new ConfigService(new InMemoryConfigRepository({ agent: { maxIterations: 8 } }));
    expect(service.resolveLimits({ maxIterations: 20 }).maxIterations).toBe(8);
    expect(service.resolveLimits({ maxIterations: 3 }).maxIterations).toBe(3);
    expect(service.resolveLimits().maxIterations).toBe(8);
  });
});

describe("모델 정책 검사", () => {
  const checker = new ModelPolicyChecker(agentConfigSchema.parse({}).modelPolicy);
  const base = testModel();

  it("중국 모델과 파생 모델을 차단한다", () => {
    expect(checker.check({ ...base, id: "qwen2.5-7b", displayName: "Qwen2.5 7B" }).passed).toBe(false);
    expect(
      checker.check({ ...base, displayName: "Distill Llama 8B", baseModel: "deepseek-ai/DeepSeek-R1-Distill-Llama-8B" }).passed,
    ).toBe(false);
    expect(checker.check({ ...base, vendorCountry: "CN" }).passed).toBe(false);
    expect(checker.check({ ...base, displayName: "A.X 4.0 Light", vendor: "SKT", vendorCountry: "KR" }).passed).toBe(false);
  });

  it("허용 라이선스가 아니면 차단한다", () => {
    const result = checker.check({ ...base, license: "cc-by-nc-4.0" });
    expect(result.passed).toBe(false);
    expect(result.violations[0]).toContain("라이선스");
  });

  it("정상 모델은 통과한다(짧은 키워드 오탐 없음)", () => {
    expect(checker.check({ ...base, id: "kanana-1.5-8b", displayName: "Kanana", vendor: "Kakao" }).passed).toBe(true);
    expect(checker.check({ ...base, displayName: "Phi-4-mini", license: "mit" }).passed).toBe(true);
  });
});

describe("JSON Schema 모드 변환기", () => {
  const tools = [
    { type: "function" as const, function: { name: "calc", description: "계산", parameters: { type: "object" } } },
  ];

  it("Tool별 판별 유니온 스키마를 만든다", () => {
    const schema = buildJsonModeSchema(tools) as { anyOf: unknown[] };
    expect(schema.anyOf).toHaveLength(2); // calc + final
  });

  it("응답을 해석한다", () => {
    expect(parseJsonModeResponse('{"type":"final","content":"안녕"}')).toEqual({ kind: "final", content: "안녕" });
    expect(parseJsonModeResponse('{"type":"tool_call","name":"calc","arguments":{"x":1}}').kind).toBe("tool_call");
    expect(parseJsonModeResponse('{"type":"tool_ca').kind).toBe("invalid");
  });

  it("tool 메시지를 user <tool_result>로 바꾸고 연속 user를 합친다", () => {
    const converted = toJsonModeMessages(
      [
        { role: "system", content: "규칙" },
        { role: "user", content: "질문" },
        { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "calc", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "1", name: "calc", content: "42" },
        { role: "user", content: "추가 안내" },
      ],
      tools,
    );
    expect(converted.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(converted[3]?.content).toContain('<tool_result name="calc">');
    expect(converted[3]?.content).toContain("추가 안내");
    expect(converted[0]?.content).toContain("응답 형식");
  });
});

describe("RunGuard / LoopDetector / InferenceQueue", () => {
  const limits = {
    maxIterations: 2,
    maxToolCallsPerIteration: 3,
    maxTotalToolCalls: 5,
    maxGeneratedTokens: 1_000,
    maxTotalTokens: 5_000,
    maxWallTimeSec: 60,
    maxTokensPerResponse: 512,
    temperature: 0.2,
  };

  it("반복·토큰 상한을 판단한다", () => {
    const guard = new RunGuard(limits);
    expect(guard.checkBeforeIteration()).toBeNull();
    guard.iterations = 2;
    expect(guard.checkBeforeIteration()).toBe("max_iterations");

    const tokenGuard = new RunGuard(limits);
    tokenGuard.recordUsage({ promptTokens: 4_000, completionTokens: 1_000, estimated: false }, null);
    expect(tokenGuard.checkBeforeIteration()).toBe("max_total_tokens");
  });

  it("응답 토큰 예산은 남은 양을 넘지 않는다", () => {
    const guard = new RunGuard(limits);
    guard.recordUsage({ promptTokens: 0, completionTokens: 900, estimated: false }, null);
    expect(guard.responseTokenBudget(100)).toBe(100);
  });

  it("일시정지 구간은 실행 시간에서 제외한다", () => {
    let now = 0;
    const guard = new RunGuard(limits, () => now);
    guard.resumeClock();
    now = 1_000;
    guard.pauseClock();
    now = 50_000; // 대기열 대기
    guard.resumeClock();
    now = 51_000;
    expect(guard.elapsedMs).toBe(2_000);
    guard.dispose();
  });

  it("같은 인자(키 순서 무관) 반복을 감지한다", () => {
    const detector = new LoopDetector(3);
    expect(detector.record("a", '{"x":1,"y":2}')).toBe("ok");
    expect(detector.record("a", '{ "y": 2, "x": 1 }')).toBe("ok");
    expect(detector.record("a", '{"x":1,"y":2}')).toBe("warn");
    expect(detector.record("a", '{"x":1,"y":2}')).toBe("stop");
    expect(detector.record("b", "{}")).toBe("ok");
  });

  it("대기열은 순서대로 슬롯을 배정하고 시간 초과 시 실패한다", async () => {
    const queue = new InferenceQueue(1);
    const first = await queue.acquire(new AbortController().signal, 1_000);
    const order: string[] = [];
    const second = queue.acquire(new AbortController().signal, 1_000).then((t) => {
      order.push("second");
      return t;
    });
    expect(queue.stats.waiting).toBe(1);
    first.release();
    (await second).release();
    expect(order).toEqual(["second"]);

    const blocker = await queue.acquire(new AbortController().signal, 1_000);
    await expect(queue.acquire(new AbortController().signal, 30)).rejects.toThrow("대기열");
    blocker.release();
  });
});

describe("기타", () => {
  it("SSE 파서는 청크 경계와 한글 멀티바이트를 처리한다", async () => {
    const bytes = new TextEncoder().encode('event: a\ndata: {"t":"한글"}\n\n: keep-alive\n\ndata: [DONE]\n\n');
    // 일부러 한글 바이트 중간에서 자른다.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 20));
        controller.enqueue(bytes.slice(20));
        controller.close();
      },
    });
    const messages = [];
    for await (const message of parseSseStream(stream)) messages.push(message);
    expect(messages).toEqual([
      { event: "a", data: '{"t":"한글"}' },
      { event: null, data: "[DONE]" },
    ]);
  });

  it("토큰 추정: 한글은 글자당 약 1토큰", () => {
    expect(estimateTextTokens("가나다라마")).toBeGreaterThanOrEqual(5);
    expect(estimateTextTokens("hello world")).toBeLessThan(6);
  });

  it("컨텍스트가 넘치면 오래된 Tool 결과부터 생략한다", () => {
    const big = "가".repeat(2_000);
    const result = fitToContext(
      { role: "system", content: "s" },
      [],
      [
        { role: "user", content: "q" },
        { role: "tool", tool_call_id: "1", content: big },
        { role: "tool", tool_call_id: "2", content: big },
        { role: "tool", tool_call_id: "3", content: big },
      ],
      [],
      5_000,
    );
    expect(result.trimmed).toBe(true);
    expect(result.messages[2]?.content).toContain("생략");
    expect(result.messages[4]?.content).toBe(big); // 최근 결과는 유지
  });

  it("GTX 1650(4GB)에서 8B 모델은 부분 오프로딩된다", () => {
    const GB = 1024 ** 3;
    const plan = planGpuLayers({
      model: { ...testModel(), layerCount: 32, paramsB: 8, kvCacheBytesPerTokenF16: 131_072 },
      modelFileBytes: 4.9 * GB,
      gpu: { name: "GTX 1650", totalVramBytes: 4 * GB, usedVramBytes: 0.3 * GB },
      cacheType: "q8_0",
      contextPerSlot: 8_192,
      slots: 1,
    });
    expect(plan.nGpuLayers).toBeGreaterThan(10);
    expect(plan.nGpuLayers).toBeLessThan(32);
  });

  it("llama-server 인자: 슬롯 수만큼 전체 컨텍스트를 늘린다", () => {
    const args = buildLlamaServerArgs({
      modelFile: "m.gguf",
      runtime: agentConfigSchema.parse({}).runtime,
      contextPerSlot: 8_192,
      slots: 2,
      nGpuLayers: 20,
      threads: 6,
    });
    expect(args.join(" ")).toContain("-c 16384 --parallel 2 -ngl 20 -t 6");
    expect(args).toContain("--jinja");
    expect(args).toContain("q8_0");
  });
});
