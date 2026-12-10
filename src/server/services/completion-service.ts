/**
 * CompletionService – IDE 코드 자동완성 서버 관리 + FIM 요청 처리 (설계서 §4, §11.4) – [Phase 4]
 * =============================================================================
 * - 자동완성용 llama-server를 채팅·임베딩 서버와 별도 프로세스로 실행한다(completion.port).
 *   채팅 모델과 슬롯을 나눠 쓰지 않으므로 채팅이 길게 돌아도 자동완성이 막히지 않는다.
 * - T1(GTX 1650)에서는 기본 꺼짐. CPU로 돌리면 1K 토큰 처리에 수 초가 걸려 체감이 나쁘고,
 *   GPU에 올리면 채팅 모델의 -ngl이 줄어든다(설계서 §11.4). T2 이상에서 켜는 것을 권장한다.
 * - "늦은 자동완성은 쓸모가 없다"
 *     · 서버가 아직 준비 중이면 기다리지 않고 빈 결과를 돌려준다(백그라운드로 시작).
 *     · 자동완성 전용 대기열에서 completion.maxQueueWaitMs(기본 0.5초)를 넘기면 빈 결과.
 *     · IDE가 요청을 취소하면(다음 글자 입력) 생성도 바로 멈춘다.
 * - 앞뒤 코드가 길면 컨텍스트에 맞게 커서 가까운 쪽만 남긴다.
 */
import fs from "node:fs";
import path from "node:path";
import type { RuntimeState } from "@/shared/types/runtime";
import { AppError, errorMessage, isAppError } from "../errors";
import type { CompletionProvider } from "../providers/completion-provider";
import { InferenceQueue } from "../queue/inference-queue";
import { LlamaProcess, llamaServerExecutable } from "../runtime/llama-process";
import { createLlamaApiKey, formatArgsForLog } from "../runtime/llama-server-args";
import type { ConfigService } from "./config-service";
import type { ModelService } from "./model-service";

/** 화면 표시용 상태 */
export interface CompletionStatus {
  enabled: boolean;
  state: RuntimeState;
  managed: boolean;
  modelId: string;
  modelName: string | null;
  baseUrl: string;
  lastError: string | null;
  /** 실행 중인 자동완성 서버의 동시 처리 수(--parallel). 관리 모드에서 실행 중이 아니면 null */
  runningSlots: number | null;
  /** 설정의 completion.slots가 실행 중인 서버와 달라 자동완성 서버를 다시 시작해야 하는지 */
  restartRequired: boolean;
}

/** 자동완성 요청 (OpenAI /v1/completions에서 변환) */
export interface CompletionRequest {
  prompt: string;
  suffix: string;
  maxTokens?: number;
  temperature?: number;
  stop?: string[];
}

/** 자동완성 결과 */
export interface CompletionResult {
  text: string;
  promptTokens: number;
  completionTokens: number;
  finishReason: "stop" | "length";
  /** 생성하지 않고 빈 결과를 돌려준 이유 (starting: 서버 준비 중 / busy: 대기 시간 초과) */
  skipped: "starting" | "busy" | null;
}

/** 글자 수 ≈ 토큰 수 × 이 값 (코드 기준 보수적 추정) */
const CHARS_PER_TOKEN = 3;

/**
 * 앞뒤 코드를 컨텍스트 예산에 맞게 자르기
 * - 커서와 가까운 부분이 가장 중요하므로 prefix는 뒤쪽, suffix는 앞쪽을 남긴다.
 * - 예산의 약 75%를 prefix에, 나머지를 suffix에 쓴다. 한쪽이 짧으면 남는 몫을 다른 쪽에 준다.
 * - 줄 중간에서 잘리지 않도록 줄 경계에 맞춘다.
 */
export function fitInfillContext(prefix: string, suffix: string, budgetTokens: number): { prefix: string; suffix: string } {
  const budget = Math.max(64, budgetTokens) * CHARS_PER_TOKEN;
  let prefixBudget = Math.floor(budget * 0.75);
  let suffixBudget = budget - prefixBudget;
  if (suffix.length < suffixBudget) prefixBudget += suffixBudget - suffix.length;
  if (prefix.length < prefixBudget) suffixBudget += prefixBudget - prefix.length;

  let p = prefix;
  if (p.length > prefixBudget) {
    p = p.slice(p.length - prefixBudget);
    const newline = p.indexOf("\n");
    if (newline >= 0 && newline < p.length - 1) p = p.slice(newline + 1);
  }
  let s = suffix;
  if (s.length > suffixBudget) {
    s = s.slice(0, suffixBudget);
    const newline = s.lastIndexOf("\n");
    if (newline > 0) s = s.slice(0, newline + 1);
  }
  return { prefix: p, suffix: s };
}

export class CompletionService {
  private state: RuntimeState = "stopped";
  private lastError: string | null = null;
  private starting: Promise<void> | null = null;
  private readonly process: LlamaProcess;
  /** 자동완성 전용 대기열 (슬롯 수 = completion.slots) */
  private readonly queue: InferenceQueue;
  /** 현재 실행 중인 자동완성 서버의 API 키 (실행마다 새로 만든다) */
  private currentApiKey: string | null = null;
  /**
   * 실행 중인 자동완성 서버를 띄울 때 쓴 슬롯 수(--parallel). 관리 모드에서 대기열 크기·id_slot 범위의 기준이다.
   * 실행 중 설정의 completion.slots를 바꿔도 서버의 --parallel은 그대로이므로, 설정값을 따라가면
   * 서버에 없는 id_slot을 보내게 된다. 다시 시작할 때까지 이 값을 쓴다.
   */
  private launchedSlots: number | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly modelService: ModelService,
    private readonly provider: CompletionProvider,
  ) {
    this.process = new LlamaProcess("llama-completion", () => this.configService.getPaths().logsDir);
    this.process.onUnexpectedExit = (message) => {
      this.state = "error";
      this.lastError = message;
    };
    this.queue = new InferenceQueue(this.configService.get().completion.slots);
  }

  isEnabled(): boolean {
    return this.configService.get().completion.enabled;
  }

  get baseUrl(): string {
    const { completion, runtime } = this.configService.get();
    return completion.manageProcess ? `http://${runtime.host}:${completion.port}` : completion.externalBaseUrl;
  }

  /**
   * 자동완성 서버 호출 시 보낼 API 키 (Authorization: Bearer).
   * 앱이 띄운 서버에는 실행마다 무작위 키를 건다.
   * 외부 서버 모드에서는 설정의 completion.externalApiKey를 쓰고, 없으면 null. (로그에 남기지 않는다)
   */
  get apiKey(): string | null {
    const { completion } = this.configService.get();
    return completion.manageProcess ? this.currentApiKey : (completion.externalApiKey ?? null);
  }

  async getStatus(): Promise<CompletionStatus> {
    const { completion } = this.configService.get();
    if (completion.enabled && !completion.manageProcess) {
      const healthy = await LlamaProcess.checkHealth(this.baseUrl);
      this.state = healthy ? "ready" : "error";
      this.lastError = healthy ? null : `외부 자동완성 서버(${this.baseUrl})에 연결할 수 없습니다.`;
    }
    let modelName: string | null = null;
    try {
      modelName = this.modelService.get(completion.modelId).displayName;
    } catch {
      modelName = null;
    }
    const runningSlots = completion.manageProcess && this.process.running ? this.launchedSlots : null;
    const restartRequired = runningSlots !== null && runningSlots !== completion.slots;
    // 대시보드는 lastError를 보여 주므로, 다른 오류가 없으면 재시작 안내를 여기에 싣는다.
    const restartNotice = restartRequired
      ? `설정의 동시 처리 수(completion.slots=${completion.slots})가 실행 중인 자동완성 서버(${runningSlots})와 다릅니다. 자동완성 서버를 다시 시작해야 적용됩니다.`
      : null;
    return {
      enabled: completion.enabled,
      state: completion.enabled ? this.state : "stopped",
      managed: completion.manageProcess,
      modelId: completion.modelId,
      modelName,
      baseUrl: this.baseUrl,
      lastError: this.lastError ?? restartNotice,
      runningSlots,
      restartRequired,
    };
  }

  /** 서버 시작 (관리 모드). 이미 실행 중이면 바로 끝난다. */
  async start(): Promise<void> {
    if (!this.isEnabled()) throw new AppError("CONFLICT", "코드 자동완성이 꺼져 있습니다(completion.enabled=false).");
    const { completion } = this.configService.get();
    if (!completion.manageProcess) return;
    if (this.state === "ready" && this.process.running) return;
    this.starting ??= this.launch().finally(() => {
      this.starting = null;
    });
    await this.starting;
  }

  /** 서버 종료 */
  async stop(): Promise<void> {
    await this.process.stop();
    this.state = "stopped";
    this.launchedSlots = null;
  }

  /** 자동완성 llama-server 실행 */
  private async launch(): Promise<void> {
    const config = this.configService.get();
    const { completion } = config;
    const paths = this.configService.getPaths();
    this.state = "starting";
    this.lastError = null;
    try {
      const model = this.modelService.getLoadable(completion.modelId, "completion");
      // GPU에 올리면 CUDA 빌드, 아니면 CPU 빌드를 우선 쓴다.
      const preferred = completion.gpuLayers > 0 ? [paths.cudaBinDir, paths.cpuBinDir] : [paths.cpuBinDir, paths.cudaBinDir];
      const executable = preferred.map((dir) => llamaServerExecutable(dir)).find((exe) => fs.existsSync(exe));
      if (!executable) throw new AppError("NOT_FOUND", "llama-server 실행 파일이 없습니다(bin/ 확인).");
      const ctx = Math.min(completion.contextSize, model.maxContext);
      const slots = completion.slots;
      const apiKey = createLlamaApiKey();
      const args = [
        "-m", this.modelService.resolveModelFile(model),
        "--host", config.runtime.host,
        "--port", String(completion.port),
        "-c", String(ctx * slots),
        "--parallel", String(slots),
        "-ngl", String(completion.gpuLayers),
        "-t", String(completion.threads),
        // 앞부분이 같은 요청이 반복되므로 KV 캐시 재사용
        "--cache-reuse", "256",
        // 보안: 같은 PC의 웹 페이지가 직접 호출하지 못하도록 실행마다 만든 키로 인증을 건다.
        "--api-key", apiKey,
      ];
      // 키가 로그에 남지 않도록 가린 문자열로 기록한다.
      this.process.appendLog(`[agent] 자동완성 서버 실행: ${path.basename(executable)} ${formatArgsForLog(args)}`);
      this.currentApiKey = apiKey;
      const result = await this.process.start(executable, args, this.baseUrl, config.runtime.loadTimeoutSec * 1_000);
      if (!result.ok) throw new AppError("RUNTIME_UNAVAILABLE", `자동완성 서버 시작 실패: ${result.message}`);
      this.launchedSlots = slots;
      // 처리 중인 요청이 없으면 바로 맞춘다. (있으면 complete()가 한가할 때 맞춘다)
      if (this.queue.stats.running === 0) this.queue.resize(slots);
      this.state = "ready";
    } catch (error) {
      this.state = "error";
      this.lastError = errorMessage(error);
      throw error;
    }
  }

  /** 준비 여부. 관리 모드에서 아직 안 떴으면 백그라운드로 시작만 하고 false */
  private async isReady(): Promise<boolean> {
    const { completion } = this.configService.get();
    if (!completion.manageProcess) return true; // 외부 서버는 요청해 보고 오류로 판단
    if (this.state === "ready" && this.process.running) return true;
    if (this.state !== "error") {
      void this.start().catch((error: unknown) => console.error("[completion] 시작 실패:", errorMessage(error)));
    }
    return false;
  }

  /** FIM 자동완성 */
  async complete(request: CompletionRequest, signal: AbortSignal): Promise<CompletionResult> {
    if (!this.isEnabled()) throw new AppError("NOT_FOUND", "코드 자동완성이 꺼져 있습니다(completion.enabled=false).");
    const empty = (skipped: CompletionResult["skipped"]): CompletionResult => ({
      text: "",
      promptTokens: 0,
      completionTokens: 0,
      finishReason: "stop",
      skipped,
    });
    if (!(await this.isReady())) {
      if (this.state === "error") throw new AppError("RUNTIME_UNAVAILABLE", this.lastError ?? "자동완성 서버를 시작할 수 없습니다.");
      return empty("starting");
    }

    const { completion } = this.configService.get();
    // 대기열 크기(= id_slot 범위)는 실제 서버의 --parallel에 맞춘다.
    //   관리 모드: 서버를 띄울 때 쓴 슬롯 수 (설정을 바꿔도 재시작 전까지 그대로 – getStatus()가 재시작 필요를 알린다)
    //   외부 서버: 서버 설정을 알 수 없으므로 completion.slots를 따른다.
    const slots = completion.manageProcess ? (this.launchedSlots ?? completion.slots) : completion.slots;
    if (this.queue.stats.capacity !== slots && this.queue.stats.running === 0) this.queue.resize(slots);
    let ticket;
    try {
      ticket = await this.queue.acquire(signal, completion.maxQueueWaitMs);
    } catch (error) {
      // 늦은 자동완성은 쓸모가 없으므로 오류 대신 빈 결과
      if (isAppError(error) && error.code === "QUEUE_TIMEOUT") return empty("busy");
      throw error;
    }
    try {
      const maxTokens = Math.min(request.maxTokens ?? completion.maxTokens, completion.maxTokens);
      const fitted = fitInfillContext(request.prompt, request.suffix, completion.contextSize - maxTokens - 32);
      const result = await this.provider.infill(
        {
          prefix: fitted.prefix,
          suffix: fitted.suffix,
          maxTokens,
          temperature: request.temperature ?? 0.1,
          stop: request.stop ?? [],
          slotId: ticket.slotId,
        },
        AbortSignal.any([signal, AbortSignal.timeout(completion.requestTimeoutMs)]),
      );
      return { ...result, skipped: null };
    } finally {
      ticket.release();
    }
  }
}
