/**
 * 코드 리뷰 지적 사항(중간) 수정 검증 – 런타임·게이트웨이·자동완성·벤치마크
 * =============================================================================
 * - D-1 IDE가 스트림을 끊어도 사용량 기록·슬롯 반납은 한 번만
 * - D-2 코드 자동완성은 채팅과 다른 분당 요청 수 묶음으로 센다
 * - D-3 자동완성 대기열 크기·id_slot은 실행 중인 서버의 --parallel 기준, 설정이 다르면 재시작 필요 표시
 * - D-4 GPU 메모리 부족 재시도 때 줄인 레이어로 RAM 가드를 다시 확인
 * - D-5 벤치마크가 대기열 시간 초과로 끝나도 "실행 중"에 묶이지 않는다
 * (LlamaProcess는 가짜로 바꿔 실제 llama-server 없이 검증한다)
 */
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayUsageRecord } from "@/server/repositories/audit-repository";
import { InferenceQueue } from "@/server/queue/inference-queue";
import type { LaunchResult } from "@/server/runtime/llama-process";
import { checkRamBudget, kvCacheBytes } from "@/server/runtime/memory-planner";
import type { AuditRepository } from "@/server/repositories/audit-repository";
import { BenchmarkService } from "@/server/services/benchmark-service";
import { CompletionService } from "@/server/services/completion-service";
import type { ConfigService } from "@/server/services/config-service";
import { GatewayService } from "@/server/services/gateway-service";
import type { ModelService } from "@/server/services/model-service";
import { RuntimeService } from "@/server/services/runtime-service";
import { agentConfigSchema, type AgentConfig } from "@/shared/schemas/config";
import type { HardwareInfo } from "@/shared/types/runtime";
import { createTestServices, FakeProvider, tempDir, testModel } from "./helpers";

// ---------------------------------------------------------------------------
// 가짜 LlamaProcess: start()는 테스트가 결과를 정해 줄 때까지 대기한다.
// ---------------------------------------------------------------------------
const fake = vi.hoisted(() => {
  interface PendingLaunch {
    args: string[];
    resolve: (result: { ok: true } | { ok: false; oom: boolean; message: string }) => void;
  }
  return {
    launches: [] as PendingLaunch[],
    logs: [] as string[],
    reset() {
      this.launches.length = 0;
      this.logs.length = 0;
    },
  };
});

vi.mock("@/server/runtime/llama-process", () => {
  class FakeLlamaProcess {
    running = false;
    onUnexpectedExit: ((message: string) => void) | null = null;
    appendLog(line: string): void {
      fake.logs.push(line);
    }
    clearLogs(): void {}
    recentLogs(): string[] {
      return [...fake.logs];
    }
    start(_executable: string, args: string[]): Promise<LaunchResult> {
      this.running = true;
      return new Promise((resolve) => {
        fake.launches.push({
          args,
          resolve: (result) => {
            if (!result.ok) this.running = false;
            resolve(result);
          },
        });
      });
    }
    async stop(): Promise<void> {
      this.running = false;
    }
    static async checkHealth(): Promise<boolean> {
      return true;
    }
  }
  return {
    LlamaProcess: FakeLlamaProcess,
    llamaServerExecutable: (dir: string) => path.join(dir, process.platform === "win32" ? "llama-server.exe" : "llama-server"),
  };
});

/** 대기 중인 Promise 연쇄가 진행되도록 이벤트 루프를 몇 번 돌린다. */
async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** 가짜 실행 파일이 든 bin 폴더 */
function fakeBinDir(): { dir: string; binDir: string } {
  const dir = tempDir("laa-medium-");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, process.platform === "win32" ? "llama-server.exe" : "llama-server"), "");
  return { dir, binDir };
}

/** 값을 바꿀 수 있는 설정 서비스 (테스트용) */
function mutableConfig(config: AgentConfig, dir: string, binDir: string): ConfigService {
  return {
    get: () => config,
    getPaths: () => ({ logsDir: path.join(dir, "logs"), cpuBinDir: binDir, cudaBinDir: binDir }),
  } as unknown as ConfigService;
}

// =============================================================================
// D-1 스트림 취소 시 사용량 1회 기록
// =============================================================================
describe("D-1 게이트웨이 스트림 취소", () => {
  it("IDE가 스트림을 끊으면 499로 한 번만 기록하고 슬롯을 반납한다", async () => {
    const s = createTestServices();
    const records: GatewayUsageRecord[] = [];
    // 첫 청크만 보내고 이후는 취소될 때까지 대기하는 llama-server 응답
    class StreamingProvider extends FakeProvider {
      override async forwardChatCompletion(): Promise<Response> {
        const encoder = new TextEncoder();
        const upstream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"안녕"}}]}\n\n'));
          },
          // pull을 비워 두면 두 번째 read()는 취소될 때까지 끝나지 않는다.
        });
        return new Response(upstream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
    }
    const model = testModel();
    const gateway = new GatewayService(
      s.configService,
      { ensureReady: async () => model, getActiveModel: () => model },
      new StreamingProvider([]),
      s.queue,
      s.agent,
      { recordUsage: (record) => records.push(record) },
    );
    const result = await gateway.chatCompletions(
      { model: "local/quality", stream: true, messages: [{ role: "user", content: "질문" }] },
      new AbortController().signal,
    );
    expect(typeof result.body).not.toBe("string");
    const reader = (result.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await flush(); // 다음 pull이 upstream read()에서 대기하도록
    await reader.cancel();
    await flush(10);

    expect(records).toHaveLength(1);
    expect(records[0]!.status).toBe(499);
    expect(s.queue.stats.running).toBe(0);
  });

  it("정상 종료 스트림은 200으로 한 번만 기록한다", async () => {
    const s = createTestServices();
    const records: GatewayUsageRecord[] = [];
    class FinishedProvider extends FakeProvider {
      override async forwardChatCompletion(): Promise<Response> {
        const body = 'data: {"choices":[]}\n\ndata: {"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\ndata: [DONE]\n\n';
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
    }
    const model = testModel();
    const gateway = new GatewayService(
      s.configService,
      { ensureReady: async () => model, getActiveModel: () => model },
      new FinishedProvider([]),
      s.queue,
      s.agent,
      { recordUsage: (record) => records.push(record) },
    );
    const result = await gateway.chatCompletions(
      { model: "local/quality", stream: true, messages: [{ role: "user", content: "질문" }] },
      new AbortController().signal,
    );
    const text = await new Response(result.body as ReadableStream<Uint8Array>).text();
    expect(text).toContain("[DONE]");
    await flush();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: 200, promptTokens: 7, completionTokens: 3 });
    expect(s.queue.stats.running).toBe(0);
  });
});

// =============================================================================
// D-2 자동완성 요청 수 제한 분리
// =============================================================================
describe("D-2 자동완성 분당 요청 수 분리", () => {
  function gatewayWith(config: Record<string, unknown>) {
    const s = createTestServices({ config });
    const model = testModel();
    return new GatewayService(s.configService, { ensureReady: async () => model, getActiveModel: () => model }, s.provider, s.queue, s.agent);
  }

  it("자동완성 요청이 많아도 같은 키의 채팅 요청은 막히지 않는다", () => {
    const gateway = gatewayWith({ gateway: { maxRequestsPerMinute: 2 } });
    const header = "Bearer test-key";
    for (let i = 0; i < 10; i += 1) gateway.authorize(header, "10.0.0.1", "completion");
    expect(() => gateway.authorize(header, "10.0.0.1")).not.toThrow();
    expect(() => gateway.authorize(header, "10.0.0.1")).not.toThrow();
    expect(() => gateway.authorize(header, "10.0.0.1")).toThrow("요청이 너무 많습니다");
  });

  it("자동완성은 completion.maxRequestsPerMinute로 따로 제한한다", () => {
    const gateway = gatewayWith({ gateway: { maxRequestsPerMinute: 100 }, completion: { maxRequestsPerMinute: 3 } });
    for (let i = 0; i < 3; i += 1) gateway.authorize(null, "10.0.0.2", "completion");
    expect(() => gateway.authorize(null, "10.0.0.2", "completion")).toThrow("요청이 너무 많습니다");
    // 채팅 묶음은 영향 없음
    expect(() => gateway.authorize(null, "10.0.0.2")).not.toThrow();
  });

  it("기본값은 채팅보다 넉넉하다", () => {
    const config = agentConfigSchema.parse({});
    expect(config.completion.maxRequestsPerMinute).toBeGreaterThan(config.gateway.maxRequestsPerMinute);
  });
});

// =============================================================================
// D-3 자동완성 슬롯 설정 변경
// =============================================================================
describe("D-3 자동완성 슬롯 수와 실행 중 서버", () => {
  beforeEach(() => fake.reset());

  it("설정 슬롯을 늘려도 재시작 전까지는 실행 중 서버의 --parallel 기준으로 대기열을 쓴다", async () => {
    const { dir, binDir } = fakeBinDir();
    const base = agentConfigSchema.parse({});
    const config: AgentConfig = { ...base, completion: { ...base.completion, enabled: true, manageProcess: true, slots: 1, maxQueueWaitMs: 50 } };
    const configService = mutableConfig(config, dir, binDir);
    const modelService = {
      getLoadable: () => ({ ...testModel(), id: "code", kind: "completion" }),
      get: () => ({ ...testModel(), id: "code", displayName: "코드 모델" }),
      resolveModelFile: () => path.join(dir, "code.gguf"),
    } as unknown as ModelService;

    const slotIds: number[] = [];
    const pending: (() => void)[] = [];
    const service = new CompletionService(configService, modelService, {
      infill: (request) => {
        slotIds.push(request.slotId ?? -1);
        return new Promise((resolve) => {
          pending.push(() => resolve({ text: "x", promptTokens: 1, completionTokens: 1, finishReason: "stop" }));
        });
      },
    });

    const starting = service.start();
    await flush();
    expect(fake.launches).toHaveLength(1);
    expect(fake.launches[0]!.args[fake.launches[0]!.args.indexOf("--parallel") + 1]).toBe("1");
    fake.launches[0]!.resolve({ ok: true });
    await starting;

    // 실행 중에 슬롯 수를 3으로 바꾼다.
    config.completion = { ...config.completion, slots: 3 };
    const status = await service.getStatus();
    expect(status.runningSlots).toBe(1);
    expect(status.restartRequired).toBe(true);
    expect(status.lastError).toContain("다시 시작");

    const first = service.complete({ prompt: "a", suffix: "" }, new AbortController().signal);
    await flush();
    // 서버에는 슬롯이 1개뿐이므로 두 번째 요청은 존재하지 않는 id_slot을 쓰지 않고 busy로 빠진다.
    const second = await service.complete({ prompt: "b", suffix: "" }, new AbortController().signal);
    expect(second.skipped).toBe("busy");
    pending.forEach((release) => release());
    await first;
    expect(slotIds).toEqual([0]);

    // 재시작하면 새 슬롯 수가 적용된다.
    await service.stop();
    const restarting = service.start();
    await flush();
    expect(fake.launches[1]!.args[fake.launches[1]!.args.indexOf("--parallel") + 1]).toBe("3");
    fake.launches[1]!.resolve({ ok: true });
    await restarting;
    const after = await service.getStatus();
    expect(after.runningSlots).toBe(3);
    expect(after.restartRequired).toBe(false);
    expect(after.lastError).toBeNull();
  });
});

// =============================================================================
// D-4 GPU 메모리 부족 재시도 때 RAM 가드 재확인
// =============================================================================
describe("D-4 OOM 재시도와 RAM 가드", () => {
  beforeEach(() => fake.reset());

  it("레이어를 줄이면 RAM 가드를 다시 확인하고, 부족하면 재시도를 멈춘다", async () => {
    const { dir, binDir } = fakeBinDir();
    const base = agentConfigSchema.parse({});
    const config: AgentConfig = {
      ...base,
      runtime: { ...base.runtime, manageProcess: true, backend: "cuda", nGpuLayers: "auto" },
    };
    const GB = 1024 ** 3;
    // 레이어 10개, 파일 100GB → 레이어 4개를 CPU로 내리면 RAM 40GB가 더 필요하다.
    const model = { ...testModel(), id: "big", displayName: "큰 모델", fileSizeBytes: 100 * GB };
    const slots = 1;
    const contextPerSlot = Math.min(config.llm.contextSize, model.maxContext);
    const kvBytes = kvCacheBytes(model, config.runtime.kvCacheType, contextPerSlot, slots);
    // 전체 GPU 적재일 때만 통과하는 RAM
    const totalRamBytes = checkRamBudget({ modelFileBytes: 100 * GB, gpuLayers: 10, layerCount: 10, kvBytes, totalRamBytes: 0 })
      .requiredBytes + 10 * GB;

    const modelService = {
      modelIdForMode: () => "big",
      getLoadable: () => model,
      get: () => model,
      resolveModelFile: () => path.join(dir, "big.gguf"),
      resolveMmprojFile: () => null,
    } as unknown as ModelService;
    const runtime = new RuntimeService(mutableConfig(config, dir, binDir), modelService, new InferenceQueue(1));
    const hardware = {
      cpuModel: "test",
      physicalCores: 4,
      logicalCores: 8,
      totalRamBytes,
      freeRamBytes: totalRamBytes,
      gpu: { name: "test-gpu", totalVramBytes: 1_000 * GB, usedVramBytes: 0 },
    } as HardwareInfo;
    runtime.getHardware = async () => hardware;

    await runtime.start("quality");
    await flush();
    expect(fake.launches).toHaveLength(1); // 전체 적재로 첫 시도
    fake.launches[0]!.resolve({ ok: false, oom: true, message: "CUDA out of memory" });
    await flush(10);

    // 레이어를 줄인 재시도는 RAM이 부족하므로 실행하지 않는다.
    expect(fake.launches).toHaveLength(1);
    const status = await runtime.getStatus();
    expect(status.state).toBe("error");
    expect(status.lastError).toContain("RAM이 부족합니다");
  });
});

// =============================================================================
// D-5 벤치마크 대기열 시간 초과
// =============================================================================
describe("D-5 벤치마크 대기열 시간 초과", () => {
  it("슬롯을 얻지 못해 실패해도 다음 벤치마크를 실행할 수 있다", async () => {
    const s = createTestServices({
      config: { queue: { maxWaitSec: 1 } },
      steps: [() => ({ content: "답변" })],
    });
    const model = testModel();
    const benchmarks: unknown[] = [];
    const modelService = { store: { setBenchmark: (_id: string, value: unknown) => benchmarks.push(value) } } as unknown as ModelService;
    const audit = { add: () => undefined } as unknown as AuditRepository;
    const service = new BenchmarkService(s.configService, modelService, { ensureReady: async () => model }, s.toolService, s.provider, s.queue, audit);

    // 다른 요청이 슬롯을 계속 잡고 있다.
    const holder = await s.queue.acquire(new AbortController().signal, 1_000);
    await expect(service.run(s.admin, model.id)).rejects.toMatchObject({ code: "QUEUE_TIMEOUT" });
    holder.release();

    // 이전 실패가 running을 남기지 않았으므로 바로 다시 실행된다.
    const result = await service.run(s.admin, model.id);
    expect(result.cases).toHaveLength(4);
    expect(benchmarks).toHaveLength(1);
    expect(s.queue.stats.running).toBe(0);
  });
});
