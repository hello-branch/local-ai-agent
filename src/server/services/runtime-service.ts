/**
 * RuntimeService – 채팅용 llama-server 관리 (설계서 §10.5)
 * =============================================================================
 * 역할
 *   - 모드(fast/quality)에 맞는 모델로 llama-server 실행 (프로세스 자체는 LlamaProcess가 관리)
 *   - 하드웨어 감지 → 백엔드(CPU/CUDA) 선택 → GPU 레이어 자동 계산 → RAM 가드
 *   - GPU 메모리 부족으로 실패하면 GPU 레이어를 줄여 자동 재시도
 *   - backend=auto에서 CUDA 빌드가 다른 이유(보안 차단·DLL 누락·드라이버 문제 등)로 실패하면 CPU 빌드로 다시 실행
 *     (드라이버가 CUDA 12를 지원하지 않는 것이 확실하면 처음부터 CPU 빌드를 쓴다)
 *
 * 두 가지 운영 방식 (설정 runtime.manageProcess)
 *   - true  : 이 서비스가 llama-server를 직접 띄우고 끈다. (운영 기본)
 *   - false : 이미 실행 중인 llama-server(externalBaseUrl)에 접속만 한다. (개발·모의 서버)
 *
 * 상태 전이:  stopped → starting → ready → stopping → stopped
 *                          └→ error (시작 실패·비정상 종료)
 *
 * 시작/종료 경합 (세대 번호 generation)
 *   로드는 백그라운드로 수십 초 걸리므로 그사이 stop()이 불릴 수 있다. stop()·start()는 세대 번호를 올리고,
 *   launch()는 await 뒤마다 자기 세대가 아직 최신인지 확인해 아니면 조용히 그만둔다(띄운 프로세스도 끈다).
 *   → "종료했는데 나중에 프로세스가 뜨는" 문제와 종료 상태를 error로 덮어쓰는 문제를 막는다.
 *
 * 보안: 앱이 직접 띄우는 llama-server에는 실행마다 무작위 API 키(--api-key)를 건다. (apiKey 참고)
 */
import fs from "node:fs";
import path from "node:path";
import type { LlmMode } from "@/shared/schemas/config";
import type { ModelInfo } from "@/shared/schemas/model";
import type { HardwareInfo, RuntimeState, RuntimeStatus } from "@/shared/types/runtime";
import { AppError, errorMessage } from "../errors";
import type { InferenceQueue } from "../queue/inference-queue";
import { driverSupportsCuda12, probeHardware } from "../runtime/hardware-probe";
import { LlamaProcess, llamaServerExecutable } from "../runtime/llama-process";
import { buildLlamaServerArgs, createLlamaApiKey, formatArgsForLog } from "../runtime/llama-server-args";
import { checkRamBudget, kvCacheBytes, planGpuLayers } from "../runtime/memory-planner";
import type { ConfigService } from "./config-service";
import type { ModelService } from "./model-service";

/** 자동 재시도 시 한 번에 줄이는 GPU 레이어 수 */
const RETRY_LAYER_STEP = 4;

/** launch()가 더 새로운 start()/stop()에 밀려 중단되었음을 나타내는 내부 신호 (오류로 기록하지 않음) */
class LaunchSuperseded extends Error {
  constructor() {
    super("모델 시작이 더 새로운 시작/종료 요청으로 취소되었습니다.");
  }
}

/** 현재 로드된 모델 정보 */
interface LoadedModel {
  info: ModelInfo;
  mode: LlmMode | null;
  backend: "cpu" | "cuda";
  nGpuLayers: number;
  contextPerSlot: number;
  slots: number;
  /** [Phase 4] 이미지 입력(mmproj)을 켜고 실행했는지 */
  vision: boolean;
}

export class RuntimeService {
  private state: RuntimeState = "stopped";
  private loaded: LoadedModel | null = null;
  private lastError: string | null = null;
  private hardware: HardwareInfo | null = null;
  private readonly process: LlamaProcess;
  /** 시작/종료 요청 세대 번호. 값이 바뀌면 진행 중이던 launch()는 무효가 된다. */
  private generation = 0;
  /** 현재 실행 중인 llama-server의 API 키 (실행마다 새로 만든다) */
  private currentApiKey: string | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly modelService: ModelService,
    private readonly queue: InferenceQueue,
  ) {
    this.process = new LlamaProcess("llama-server", () => this.configService.getPaths().logsDir);
    // 준비 완료 후 프로세스가 죽으면 상태를 오류로 바꾼다.
    this.process.onUnexpectedExit = (message) => {
      this.state = "error";
      this.loaded = null;
      this.lastError = message;
    };
  }

  // ---------------------------------------------------------------------------
  // 조회
  // ---------------------------------------------------------------------------

  /** llama-server 주소 */
  get baseUrl(): string {
    const { runtime } = this.configService.get();
    return runtime.manageProcess ? `http://${runtime.host}:${runtime.port}` : runtime.externalBaseUrl;
  }

  /**
   * llama-server 호출 시 보낼 API 키 (Authorization: Bearer).
   * 외부 서버 모드에서는 설정의 runtime.externalApiKey(외부 서버의 --api-key와 같은 값)를 쓰고, 없으면 null.
   * Provider가 요청 시점마다 읽도록 getter로 둔다. (설정 파일 변경이 바로 반영되도록)
   * 보안: 이 값은 로그·응답에 절대 남기지 않는다.
   */
  get apiKey(): string | null {
    if (this.managed) return this.currentApiKey;
    return this.configService.get().runtime.externalApiKey ?? null;
  }

  /** 앱이 프로세스를 직접 관리하는지 여부 */
  get managed(): boolean {
    return this.configService.get().runtime.manageProcess;
  }

  /** 현재 로드된 모델 (외부 서버 모드에서는 설정의 기본 모드 모델로 간주) */
  getActiveModel(): ModelInfo | null {
    if (this.loaded) return this.loaded.info;
    if (!this.managed) {
      const id = this.modelService.modelIdForMode(this.configService.get().llm.defaultMode);
      try {
        return this.modelService.get(id);
      } catch {
        return null;
      }
    }
    return null;
  }

  /**
   * [Phase 4] 지금 모델이 이미지 입력을 받을 수 있는지 (VLM 보정 가능 여부)
   * 외부 서버 모드에서는 등록 정보의 mmprojFile로 판단한다(외부 서버를 --mmproj로 띄웠다고 가정).
   */
  supportsVision(): boolean {
    if (this.loaded) return this.state === "ready" && this.loaded.vision;
    if (!this.managed) return Boolean(this.getActiveModel()?.mmprojFile);
    return false;
  }

  /** 하드웨어 정보 (처음 한 번 감지 후 캐시, refresh=true면 다시 감지) */
  async getHardware(refresh = false): Promise<HardwareInfo> {
    if (!this.hardware || refresh) this.hardware = await probeHardware();
    return this.hardware;
  }

  /** 상태 조회 (화면 상단 표시, GET /api/runtime) */
  async getStatus(): Promise<RuntimeStatus> {
    const config = this.configService.get();
    // 외부 서버 모드는 프로세스를 관리하지 않으므로 /health로 상태를 판단한다.
    if (!this.managed) {
      const healthy = await LlamaProcess.checkHealth(this.baseUrl);
      this.state = healthy ? "ready" : "error";
      this.lastError = healthy ? null : `외부 llama-server(${this.baseUrl})에 연결할 수 없습니다.`;
    }
    const active = this.getActiveModel();
    return {
      state: this.state,
      managed: this.managed,
      modelId: active?.id ?? null,
      modelName: active?.displayName ?? null,
      mode: this.loaded?.mode ?? (this.managed ? null : config.llm.defaultMode),
      backend: this.loaded?.backend ?? null,
      nGpuLayers: this.loaded?.nGpuLayers ?? null,
      contextSize: this.loaded?.contextPerSlot ?? (this.managed ? null : config.llm.contextSize),
      parallelSlots: this.queue.stats.capacity,
      baseUrl: this.baseUrl,
      lastError: this.lastError,
      recentLogs: this.process.recentLogs(30),
      queue: { running: this.queue.stats.running, waiting: this.queue.stats.waiting },
      hardware: this.hardware,
      embedding: null,
    };
  }

  /**
   * 추론 가능한 상태인지 확인한다. 아니면 RUNTIME_UNAVAILABLE 오류.
   * Agent 실행·게이트웨이 요청 직전에 호출한다.
   */
  async ensureReady(): Promise<ModelInfo> {
    if (!this.managed) {
      if (!(await LlamaProcess.checkHealth(this.baseUrl, 3_000))) {
        throw new AppError("RUNTIME_UNAVAILABLE", `외부 llama-server(${this.baseUrl})에 연결할 수 없습니다.`);
      }
      const active = this.getActiveModel();
      if (!active) {
        throw new AppError("NOT_FOUND", "설정의 기본 모드 모델이 models.jsonc에 등록되어 있지 않습니다.");
      }
      return active;
    }
    if (this.state !== "ready" || !this.loaded) {
      const hint =
        this.state === "starting"
          ? "모델을 불러오는 중입니다. 잠시 후 다시 시도하세요."
          : "화면 상단의 [모델 시작] 버튼으로 모델을 먼저 로드하세요.";
      throw new AppError("RUNTIME_UNAVAILABLE", `모델이 준비되지 않았습니다. ${hint}`);
    }
    return this.loaded.info;
  }

  // ---------------------------------------------------------------------------
  // 시작 / 종료
  // ---------------------------------------------------------------------------

  /**
   * 모델 로드를 시작한다. 로드는 수십 초 걸리므로 백그라운드에서 진행하고 바로 반환한다.
   * 화면은 GET /api/runtime을 주기적으로 조회해 진행 상태를 확인한다.
   */
  async start(mode?: LlmMode): Promise<void> {
    if (!this.managed) {
      throw new AppError("CONFLICT", "외부 llama-server 모드(runtime.manageProcess=false)에서는 시작/종료를 앱에서 할 수 없습니다.");
    }
    if (this.state === "starting" || this.state === "stopping") {
      throw new AppError("CONFLICT", "이미 모델을 시작하거나 종료하는 중입니다.");
    }
    const targetMode = mode ?? this.configService.get().llm.defaultMode;
    const modelId = this.modelService.modelIdForMode(targetMode);
    // 정책 위반·파일 없음은 시작 전에 바로 알린다. (백그라운드로 넘기지 않음)
    const model = this.modelService.getLoadable(modelId);

    if (this.state === "ready" && this.loaded?.info.id === model.id) {
      // 같은 모델이 이미 로드되어 있으면 모드 표시만 바꾼다.
      this.loaded.mode = targetMode;
      return;
    }
    if (this.queue.stats.running > 0) {
      throw new AppError("CONFLICT", "실행 중인 요청이 있어 모델을 바꿀 수 없습니다. 끝난 뒤 다시 시도하세요.");
    }
    // 모델 전환이면 새 모델 로드가 실패했을 때 되돌아갈 이전 모델을 기억해 둔다.
    const previous = this.state === "ready" && this.loaded ? { info: this.loaded.info, mode: this.loaded.mode } : null;
    if (this.process.running) await this.stop();

    const generation = ++this.generation;
    this.state = "starting";
    this.lastError = null;
    this.process.clearLogs();
    // 백그라운드 로드: 실패는 state=error와 lastError로 기록된다. (전환 실패 시 이전 모델 복구 시도)
    void this.launch(model, targetMode, generation).catch((error: unknown) =>
      this.handleLaunchFailure(error, generation, previous),
    );
  }

  /** llama-server 종료 */
  async stop(): Promise<void> {
    if (!this.managed) {
      throw new AppError("CONFLICT", "외부 llama-server 모드에서는 앱에서 종료할 수 없습니다.");
    }
    // 세대를 올려 진행 중인 launch()가 더 진행하지 않게 한다. (로드 중 종료 지원)
    this.generation += 1;
    this.state = "stopping";
    try {
      await this.process.stop();
    } finally {
      this.loaded = null;
      this.currentApiKey = null;
      this.state = "stopped";
    }
  }

  // ---------------------------------------------------------------------------
  // 내부 구현
  // ---------------------------------------------------------------------------

  /** 진행 중인 launch()가 더 새로운 시작/종료 요청에 밀렸는지 */
  private superseded(generation: number): boolean {
    return generation !== this.generation;
  }

  /**
   * 백그라운드 로드 실패 처리
   * - 밀려난 실행(종료·새 시작 요청)이면 아무것도 기록하지 않는다. (stopped를 error로 덮어쓰지 않음)
   * - 모델 전환 중이었다면 이전 모델을 한 번 다시 띄워 "아무 모델도 없는" 상태를 피한다.
   */
  private async handleLaunchFailure(
    error: unknown,
    generation: number,
    previous: { info: ModelInfo; mode: LlmMode | null } | null,
  ): Promise<void> {
    if (error instanceof LaunchSuperseded || this.superseded(generation)) return;
    const reason = errorMessage(error);
    this.process.appendLog(`[agent] 시작 실패: ${reason}`);
    if (!previous) {
      this.state = "error";
      this.lastError = reason;
      return;
    }

    this.process.appendLog(`[agent] 새 모델 로드 실패 → 이전 모델(${previous.info.displayName})로 복구를 시도합니다.`);
    try {
      await this.launch(previous.info, previous.mode, generation);
      if (this.superseded(generation)) return;
      this.lastError = `새 모델 로드 실패 → 이전 모델(${previous.info.displayName})로 복구했습니다. 원인: ${reason}`;
    } catch (recoveryError) {
      if (recoveryError instanceof LaunchSuperseded || this.superseded(generation)) return;
      const recoveryReason = errorMessage(recoveryError);
      this.state = "error";
      this.lastError = `새 모델 로드 실패 → 이전 모델 복구도 실패했습니다. 원인: ${reason} / 복구 실패: ${recoveryReason}`;
      this.process.appendLog(`[agent] 이전 모델 복구 실패: ${recoveryReason}`);
    }
  }

  /**
   * 백엔드·레이어 수 결정 후 프로세스 실행, 필요 시 레이어를 줄여 재시도
   * @param generation 이 실행의 세대 번호. await 뒤마다 확인해 밀려났으면 LaunchSuperseded를 던진다.
   */
  private async launch(model: ModelInfo, mode: LlmMode | null, generation: number): Promise<void> {
    const config = this.configService.get();
    const paths = this.configService.getPaths();
    const hardware = await this.getHardware(true);
    // 하드웨어 감지(수 초) 중에 종료·재시작 요청이 왔으면 프로세스를 띄우지 않는다.
    if (this.superseded(generation)) throw new LaunchSuperseded();
    const modelFile = this.modelService.resolveModelFile(model);
    const modelFileBytes = model.fileSizeBytes ?? fs.statSync(modelFile).size;

    // 1) 백엔드 선택: auto면 NVIDIA GPU + CUDA 빌드가 모두 있고 드라이버가 CUDA 12를 지원할 때만 cuda
    const cudaExe = llamaServerExecutable(paths.cudaBinDir);
    const cpuExe = llamaServerExecutable(paths.cpuBinDir);
    const autoBackend = config.runtime.backend === "auto";
    /** GPU를 쓰지 못하고 CPU로 실행하게 된 이유 (성공해도 화면에 안내로 남긴다) */
    let gpuNotice: string | null = null;
    let backend: "cpu" | "cuda" = config.runtime.backend === "cuda" ? "cuda" : "cpu";
    if (autoBackend && hardware.gpu && fs.existsSync(cudaExe)) {
      if (driverSupportsCuda12(hardware.gpu.driverVersion)) {
        backend = "cuda";
      } else {
        gpuNotice =
          `NVIDIA 드라이버 ${hardware.gpu.driverVersion}은(는) CUDA 12를 지원하지 않아 CPU로 실행합니다. ` +
          "GPU(" + hardware.gpu.name + ")를 쓰려면 드라이버를 527.41 이상으로 업데이트하세요.";
        this.process.appendLog(`[agent] ${gpuNotice}`);
      }
    }
    let executable = backend === "cuda" ? cudaExe : cpuExe;
    if (!fs.existsSync(executable)) {
      throw new AppError("NOT_FOUND", `llama-server 실행 파일이 없습니다: ${executable} (bin/README.md의 반입 안내 참고)`);
    }

    // 2) 슬롯·컨텍스트: 단일 사용자 모드 auto = 1슬롯, 컨텍스트는 모델 최대값을 넘지 않게
    const slots =
      config.queue.parallelSlots === "auto" ? (config.mode === "multi" ? 2 : 1) : config.queue.parallelSlots;
    const contextPerSlot = Math.min(config.llm.contextSize, model.maxContext);
    const kvBytes = kvCacheBytes(model, config.runtime.kvCacheType, contextPerSlot, slots);

    // 3) GPU 레이어 수: CPU면 0, 수동 지정이면 그 값, auto면 VRAM으로 계산
    let nGpuLayers: number;
    const autoLayers = config.runtime.nGpuLayers === "auto";
    if (backend === "cpu") {
      nGpuLayers = 0;
    } else if (typeof config.runtime.nGpuLayers === "number") {
      nGpuLayers = config.runtime.nGpuLayers;
    } else if (hardware.gpu) {
      const plan = planGpuLayers({
        model,
        modelFileBytes,
        gpu: hardware.gpu,
        cacheType: config.runtime.kvCacheType,
        contextPerSlot,
        slots,
      });
      nGpuLayers = plan.nGpuLayers;
      this.process.appendLog(`[agent] GPU 레이어 계산: ${plan.reason}`);
    } else {
      nGpuLayers = 0;
    }

    // 4) RAM 가드: 부족하면 로드하지 않는다.
    //    GPU 메모리 부족으로 레이어를 줄여 다시 시도할 때도 CPU RAM으로 가는 가중치가 늘어나므로 매번 다시 확인한다.
    const assertRamBudget = (gpuLayers: number) => {
      const ram = checkRamBudget({
        modelFileBytes,
        gpuLayers: Math.min(gpuLayers, model.layerCount),
        layerCount: model.layerCount,
        kvBytes,
        totalRamBytes: hardware.totalRamBytes,
      });
      this.process.appendLog(`[agent] ${ram.message}`);
      if (!ram.ok) throw new AppError("CONFLICT", ram.message);
    };
    assertRamBudget(nGpuLayers);

    const threads = config.runtime.threads ?? hardware.physicalCores;

    // [Phase 4] 이미지 입력용 프로젝터 (VLM 보정이 켜져 있을 때만 – 메모리를 더 쓰므로)
    const mmprojFile = config.ocr.vlm.enabled ? this.modelService.resolveMmprojFile(model) : null;

    // 5) 실행 + 재시도 루프 (GPU 메모리 부족 시 레이어를 줄여 다시 시도)
    for (let attempt = 0; ; attempt += 1) {
      // 실행마다 새 API 키 (이전 프로세스의 키는 재사용하지 않음)
      const apiKey = createLlamaApiKey();
      const args = buildLlamaServerArgs({
        modelFile,
        runtime: config.runtime,
        contextPerSlot,
        slots,
        nGpuLayers,
        threads,
        // [Phase 4] VLM 보정이 켜져 있고 모델에 mmproj가 있으면 이미지 입력을 함께 켠다.
        mmprojFile,
        apiKey,
      });
      // 키가 로그(화면·파일)에 남지 않도록 가린 문자열로 기록한다.
      this.process.appendLog(`[agent] 실행(${backend}, 시도 ${attempt + 1}): ${path.basename(executable)} ${formatArgsForLog(args)}`);
      // 띄우기 직전에 다시 확인한다. (여기서 process.start 호출까지는 await가 없어 끼어들 수 없음)
      if (this.superseded(generation)) throw new LaunchSuperseded();
      // Provider가 준비 직후부터 새 키로 요청하도록 실행 전에 바꿔 둔다.
      this.currentApiKey = apiKey;
      const result = await this.process.start(executable, args, this.baseUrl, config.runtime.loadTimeoutSec * 1_000);

      if (this.superseded(generation)) {
        // 로드 중에 종료·재시작 요청이 왔다: 방금 띄운 프로세스가 살아 있으면 끄고 조용히 끝낸다.
        // (stop()이 이미 껐다면 process.stop()은 아무것도 하지 않는다)
        if (result.ok) await this.process.stop();
        throw new LaunchSuperseded();
      }

      if (result.ok) {
        try {
          this.queue.resize(slots);
        } catch (error) {
          // 대기열 슬롯 수를 맞추지 못하면 슬롯 번호가 어긋나므로, 살아 있는 프로세스를 남기지 않고 실패로 처리한다.
          await this.process.stop();
          this.currentApiKey = null;
          throw error;
        }
        this.loaded = { info: model, mode, backend, nGpuLayers, contextPerSlot, slots, vision: mmprojFile !== null };
        this.state = "ready";
        // GPU 대신 CPU로 실행하게 되었으면 화면(lastError)에 이유를 남긴다. (느린 이유를 사용자가 알 수 있게)
        if (gpuNotice) this.lastError = gpuNotice;
        this.process.appendLog(`[agent] 모델 준비 완료: ${model.displayName}`);
        return;
      }

      const canRetry =
        autoLayers && backend === "cuda" && nGpuLayers > 0 && result.oom && attempt < config.runtime.maxLoadRetries;
      if (!canRetry) {
        // backend=auto에서 CUDA 빌드가 실패하면(보안 차단·DLL 누락·드라이버 문제·재시도 소진 등) CPU 빌드로 한 번 더 실행한다.
        // backend=cuda로 직접 지정했다면 사용자가 GPU를 원한 것이므로 대체하지 않고 실패로 알린다.
        if (autoBackend && backend === "cuda" && fs.existsSync(cpuExe)) {
          gpuNotice = `GPU(CUDA) 실행에 실패해 CPU로 실행합니다. 원인: ${result.message}`;
          this.process.appendLog(`[agent] ${gpuNotice}`);
          backend = "cpu";
          executable = cpuExe;
          nGpuLayers = 0;
          // 모든 가중치가 CPU RAM으로 오므로 다시 확인한다. 부족하면 두 원인을 함께 알린다.
          try {
            assertRamBudget(0);
          } catch (error) {
            throw new AppError("RUNTIME_UNAVAILABLE", `${result.message} / CPU로 대체 실행 불가: ${errorMessage(error)}`);
          }
          continue;
        }
        throw new AppError("RUNTIME_UNAVAILABLE", result.message);
      }

      // 999(전체 적재)였다면 실제 레이어 수부터 줄여 나간다.
      nGpuLayers = Math.max(0, Math.min(nGpuLayers, model.layerCount) - RETRY_LAYER_STEP);
      this.process.appendLog(`[agent] GPU 메모리 부족 → GPU 레이어를 ${nGpuLayers}개로 줄여 다시 시도합니다.`);
      // 줄인 레이어만큼 RAM을 더 쓰므로 다시 확인한다. 부족하면 재시도를 멈추고 RAM 오류로 끝낸다(스왑·시스템 멈춤 방지).
      assertRamBudget(nGpuLayers);
    }
  }
}
