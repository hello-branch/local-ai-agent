/**
 * GPU 감지·CUDA 실패 시 CPU 대체 실행 검증
 * =============================================================================
 * - nvidia-smi 후보 경로: PATH에 없을 때 오래된 드라이버 설치 위치(NVSMI)도 찾는다
 * - nvidia-smi 출력 해석 (GTX 1650 4GB 예시, 드라이버 버전 포함)
 * - 드라이버의 CUDA 12 지원 판정 (Windows 527.41 이상)
 * - backend=auto: CUDA 빌드가 메모리 부족이 아닌 이유로 실패하면 CPU 빌드로 다시 실행하고 안내를 남긴다
 * - backend=auto: 드라이버가 CUDA 12를 지원하지 않으면 처음부터 CPU 빌드
 * - backend=cuda(직접 지정): 대체하지 않고 실패로 알린다
 * (LlamaProcess는 가짜로 바꿔 실제 llama-server 없이 검증한다)
 */
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InferenceQueue } from "@/server/queue/inference-queue";
import { driverSupportsCuda12, nvidiaSmiCandidates, parseNvidiaSmiOutput } from "@/server/runtime/hardware-probe";
import type { LaunchResult } from "@/server/runtime/llama-process";
import type { ConfigService } from "@/server/services/config-service";
import type { ModelService } from "@/server/services/model-service";
import { RuntimeService } from "@/server/services/runtime-service";
import { agentConfigSchema, type AgentConfig } from "@/shared/schemas/config";
import type { HardwareInfo } from "@/shared/types/runtime";
import { tempDir, testModel } from "./helpers";

// ---------------------------------------------------------------------------
// 가짜 LlamaProcess: 실행 파일 경로를 기록하고, 결과는 테스트가 정해 준다.
// ---------------------------------------------------------------------------
const fake = vi.hoisted(() => ({
  launches: [] as { executable: string; args: string[]; resolve: (result: LaunchResult) => void }[],
  logs: [] as string[],
  reset() {
    this.launches.length = 0;
    this.logs.length = 0;
  },
}));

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
    start(executable: string, args: string[]): Promise<LaunchResult> {
      this.running = true;
      return new Promise((resolve) => {
        fake.launches.push({
          executable,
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

async function flush(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

const GB = 1024 ** 3;
const exeName = process.platform === "win32" ? "llama-server.exe" : "llama-server";

/** CPU·CUDA 빌드 폴더와 가짜 실행 파일 */
function fakeBins(): { dir: string; cpuBinDir: string; cudaBinDir: string } {
  const dir = tempDir("laa-gpu-");
  const cpuBinDir = path.join(dir, "bin", "cpu");
  const cudaBinDir = path.join(dir, "bin", "cuda");
  for (const binDir of [cpuBinDir, cudaBinDir]) {
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, exeName), "");
  }
  return { dir, cpuBinDir, cudaBinDir };
}

/** GTX 1650 4GB PC (RAM 16GB) */
function gtx1650(driverVersion: string | undefined = "537.58"): HardwareInfo {
  return {
    cpuModel: "test",
    physicalCores: 4,
    logicalCores: 8,
    totalRamBytes: 16 * GB,
    freeRamBytes: 12 * GB,
    gpu: { name: "NVIDIA GeForce GTX 1650", totalVramBytes: 4 * GB, usedVramBytes: 0.3 * GB, ...(driverVersion ? { driverVersion } : {}) },
  };
}

function createRuntime(backend: "auto" | "cuda", hardware: HardwareInfo) {
  const { dir, cpuBinDir, cudaBinDir } = fakeBins();
  const base = agentConfigSchema.parse({});
  const config: AgentConfig = { ...base, runtime: { ...base.runtime, manageProcess: true, backend, nGpuLayers: "auto" } };
  const configService = {
    get: () => config,
    getPaths: () => ({ logsDir: path.join(dir, "logs"), cpuBinDir, cudaBinDir }),
  } as unknown as ConfigService;
  // 4GB 모델 (레이어 10개) – VRAM 4GB에는 일부 레이어만 올라간다.
  const model = { ...testModel(), fileSizeBytes: 4 * GB };
  const modelService = {
    modelIdForMode: () => model.id,
    getLoadable: () => model,
    get: () => model,
    resolveModelFile: () => path.join(dir, "model.gguf"),
    resolveMmprojFile: () => null,
  } as unknown as ModelService;
  const runtime = new RuntimeService(configService, modelService, new InferenceQueue(1));
  runtime.getHardware = async () => hardware;
  return { runtime, cpuExe: path.join(cpuBinDir, exeName), cudaExe: path.join(cudaBinDir, exeName) };
}

/** 인자 목록에서 --n-gpu-layers(-ngl) 값 */
function gpuLayersArg(args: string[]): string | undefined {
  const index = args.findIndex((arg) => arg === "--n-gpu-layers" || arg === "-ngl");
  return index >= 0 ? args[index + 1] : undefined;
}

// =============================================================================
// GPU 감지
// =============================================================================
describe("NVIDIA GPU 감지", () => {
  it("Windows에서는 PATH 다음으로 오래된 드라이버의 NVSMI 폴더와 System32를 찾는다", () => {
    const candidates = nvidiaSmiCandidates({ ProgramW6432: "C:\\Program Files", SystemRoot: "C:\\Windows" }, "win32");
    expect(candidates).toEqual([
      "nvidia-smi",
      "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe",
      "C:\\Windows\\System32\\nvidia-smi.exe",
    ]);
    expect(nvidiaSmiCandidates({}, "linux")).toEqual(["nvidia-smi"]);
  });

  it("GTX 1650 4GB 출력을 GPU로 해석한다 (VRAM이 작아도 GPU 없음으로 보지 않는다)", () => {
    const gpu = parseNvidiaSmiOutput("NVIDIA GeForce GTX 1650, 4096, 312, 537.58\r\n");
    expect(gpu).toEqual({
      name: "NVIDIA GeForce GTX 1650",
      totalVramBytes: 4096 * 1024 * 1024,
      usedVramBytes: 312 * 1024 * 1024,
      driverVersion: "537.58",
    });
    // 드라이버 버전 열이 없거나 이상해도 GPU 정보는 살린다.
    expect(parseNvidiaSmiOutput("NVIDIA GeForce GTX 1650, 4096, 312")?.driverVersion).toBeUndefined();
    expect(parseNvidiaSmiOutput("NVIDIA GeForce GTX 1650, 4096, 312, [N/A]")?.driverVersion).toBeUndefined();
    expect(parseNvidiaSmiOutput("")).toBeNull();
    expect(parseNvidiaSmiOutput(null)).toBeNull();
    expect(parseNvidiaSmiOutput("NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.")).toBeNull();
  });

  it("드라이버의 CUDA 12 지원 여부 (Windows 527.41 이상)", () => {
    expect(driverSupportsCuda12("537.58", "win32")).toBe(true);
    expect(driverSupportsCuda12("527.41", "win32")).toBe(true);
    expect(driverSupportsCuda12("527.37", "win32")).toBe(false);
    expect(driverSupportsCuda12("472.12", "win32")).toBe(false);
    expect(driverSupportsCuda12("525.60.13", "linux")).toBe(true);
    expect(driverSupportsCuda12("515.65.01", "linux")).toBe(false);
    // 모르면 막지 않는다 (실행해 보고 실패하면 CPU로 대체)
    expect(driverSupportsCuda12(undefined, "win32")).toBe(true);
  });
});

// =============================================================================
// CPU 대체 실행
// =============================================================================
describe("CUDA 실행 실패 시 CPU 대체", () => {
  beforeEach(() => fake.reset());

  it("auto: GTX 1650이면 CUDA 빌드로 일부 레이어를 GPU에 올린다", async () => {
    const { runtime, cudaExe } = createRuntime("auto", gtx1650());
    await runtime.start("quality");
    await flush();
    expect(fake.launches).toHaveLength(1);
    expect(fake.launches[0]!.executable).toBe(cudaExe);
    const layers = Number(gpuLayersArg(fake.launches[0]!.args));
    expect(layers).toBeGreaterThan(0);
    expect(layers).toBeLessThan(10); // 4GB 모델은 4GB VRAM에 전부 올라가지 않는다

    fake.launches[0]!.resolve({ ok: true });
    await flush();
    const status = await runtime.getStatus();
    expect(status.state).toBe("ready");
    expect(status.backend).toBe("cuda");
    expect(status.lastError).toBeNull();
  });

  it("auto: CUDA 빌드가 차단 등으로 실패하면 CPU 빌드로 다시 실행하고 이유를 남긴다", async () => {
    const { runtime, cudaExe, cpuExe } = createRuntime("auto", gtx1650());
    await runtime.start("quality");
    await flush();
    expect(fake.launches[0]!.executable).toBe(cudaExe);
    fake.launches[0]!.resolve({ ok: false, oom: false, message: "llama-server 실행 실패: spawn UNKNOWN (Windows 스마트 앱 컨트롤…)" });
    await flush();

    expect(fake.launches).toHaveLength(2);
    expect(fake.launches[1]!.executable).toBe(cpuExe);
    expect(gpuLayersArg(fake.launches[1]!.args) ?? "0").toBe("0");
    fake.launches[1]!.resolve({ ok: true });
    await flush();

    const status = await runtime.getStatus();
    expect(status.state).toBe("ready");
    expect(status.backend).toBe("cpu");
    expect(status.nGpuLayers).toBe(0);
    expect(status.lastError).toContain("CPU로 실행합니다");
    expect(status.lastError).toContain("spawn UNKNOWN");
  });

  it("auto: CPU 빌드도 실패하면 오류로 끝난다", async () => {
    const { runtime } = createRuntime("auto", gtx1650());
    await runtime.start("quality");
    await flush();
    fake.launches[0]!.resolve({ ok: false, oom: false, message: "CUDA driver version is insufficient" });
    await flush();
    fake.launches[1]!.resolve({ ok: false, oom: false, message: "CPU 실행 실패" });
    await flush();

    expect(fake.launches).toHaveLength(2);
    const status = await runtime.getStatus();
    expect(status.state).toBe("error");
    expect(status.lastError).toContain("CPU 실행 실패");
  });

  it("auto: 드라이버가 CUDA 12를 지원하지 않으면 처음부터 CPU 빌드로 실행한다", async () => {
    const { runtime, cpuExe } = createRuntime("auto", gtx1650("472.12"));
    await runtime.start("quality");
    await flush();
    expect(fake.launches).toHaveLength(1);
    expect(fake.launches[0]!.executable).toBe(cpuExe);
    fake.launches[0]!.resolve({ ok: true });
    await flush();

    const status = await runtime.getStatus();
    expect(status.backend).toBe("cpu");
    expect(status.lastError).toContain("472.12");
    expect(status.lastError).toContain("527.41");
  });

  it("cuda(직접 지정): 실패해도 CPU로 대체하지 않는다", async () => {
    const { runtime, cudaExe } = createRuntime("cuda", gtx1650());
    await runtime.start("quality");
    await flush();
    expect(fake.launches[0]!.executable).toBe(cudaExe);
    fake.launches[0]!.resolve({ ok: false, oom: false, message: "llama-server 실행 실패: spawn UNKNOWN" });
    await flush();

    expect(fake.launches).toHaveLength(1);
    const status = await runtime.getStatus();
    expect(status.state).toBe("error");
    expect(status.lastError).toContain("spawn UNKNOWN");
  });
});
