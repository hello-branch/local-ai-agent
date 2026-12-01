/**
 * EmbeddingService – 임베딩 서버 관리 + 문서·검색어 임베딩 (설계서 §4.3, §7)
 * =============================================================================
 * - 임베딩용 llama-server(--embedding)를 채팅 서버와 별도 프로세스로 실행한다.
 *   CPU 전용(-ngl 0), 적은 스레드로 돌려 채팅 추론(GPU)과 자원을 나눈다.
 * - "처음 필요할 때" 자동으로 시작한다(문서 업로드·검색 시). 별도 버튼이 필요 없다.
 * - 임베딩 모델마다 정해진 지시문(prefix)을 붙인다.
 *     EmbeddingGemma: 검색어 "task: search result | query: ", 문서 "title: none | text: "
 *     multilingual-e5: 검색어 "query: ", 문서 "passage: "
 *   (models.jsonc의 embeddingQueryPrefix / embeddingDocumentPrefix)
 * - embedding.enabled=false면 isEnabled()가 false가 되어 키워드 검색만 사용한다.
 */
import fs from "node:fs";
import path from "node:path";
import type { ModelInfo } from "@/shared/schemas/model";
import type { EmbeddingStatus, RuntimeState } from "@/shared/types/runtime";
import { AppError, errorMessage } from "../errors";
import type { EmbeddingProvider } from "../providers/embedding-provider";
import { LlamaProcess, llamaServerExecutable } from "../runtime/llama-process";
import { createLlamaApiKey, formatArgsForLog } from "../runtime/llama-server-args";
import type { ConfigService } from "./config-service";
import type { ModelService } from "./model-service";

export class EmbeddingService {
  private state: RuntimeState = "stopped";
  private lastError: string | null = null;
  private dimensions: number | null = null;
  /** 동시에 여러 곳에서 ensureReady()를 불러도 한 번만 시작하도록 공유하는 Promise */
  private starting: Promise<void> | null = null;
  private readonly process: LlamaProcess;
  /** 현재 실행 중인 임베딩 서버의 API 키 (실행마다 새로 만든다) */
  private currentApiKey: string | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly modelService: ModelService,
    private readonly provider: EmbeddingProvider,
  ) {
    this.process = new LlamaProcess("llama-embedding", () => this.configService.getPaths().logsDir);
    this.process.onUnexpectedExit = (message) => {
      this.state = "error";
      this.lastError = message;
    };
  }

  /** 임베딩 사용 여부 */
  isEnabled(): boolean {
    return this.configService.get().embedding.enabled;
  }

  /** 현재 설정의 임베딩 모델 ID */
  get modelId(): string {
    return this.configService.get().embedding.modelId;
  }

  /** 임베딩 서버 주소 */
  get baseUrl(): string {
    const { embedding, runtime } = this.configService.get();
    return embedding.manageProcess ? `http://${runtime.host}:${embedding.port}` : embedding.externalBaseUrl;
  }

  /**
   * 임베딩 서버 호출 시 보낼 API 키 (Authorization: Bearer).
   * 앱이 띄운 서버에는 실행마다 무작위 키를 건다.
   * 외부 서버 모드에서는 설정의 embedding.externalApiKey를 쓰고, 없으면 null. (로그에 남기지 않는다)
   */
  get apiKey(): string | null {
    const { embedding } = this.configService.get();
    return embedding.manageProcess ? this.currentApiKey : (embedding.externalApiKey ?? null);
  }

  /** 상태 (화면 표시용). 임베딩이 꺼져 있으면 null */
  async getStatus(): Promise<EmbeddingStatus | null> {
    if (!this.isEnabled()) return null;
    const { embedding } = this.configService.get();
    if (!embedding.manageProcess) {
      const healthy = await LlamaProcess.checkHealth(this.baseUrl);
      this.state = healthy ? "ready" : "error";
      this.lastError = healthy ? null : `외부 임베딩 서버(${this.baseUrl})에 연결할 수 없습니다.`;
    }
    let modelName: string | null = null;
    try {
      modelName = this.modelService.get(this.modelId).displayName;
    } catch {
      modelName = null;
    }
    return {
      state: this.state,
      managed: embedding.manageProcess,
      modelId: this.modelId,
      modelName,
      baseUrl: this.baseUrl,
      dimensions: this.dimensions,
      lastError: this.lastError,
    };
  }

  /** 임베딩 모델 정보 (지시문 등) */
  private model(): ModelInfo {
    return this.modelService.get(this.modelId);
  }

  /** 임베딩 서버가 준비될 때까지 기다린다. (관리 모드면 필요 시 실행) */
  async ensureReady(): Promise<void> {
    if (!this.isEnabled()) throw new AppError("CONFLICT", "임베딩이 꺼져 있습니다(embedding.enabled=false).");
    const { embedding } = this.configService.get();

    if (!embedding.manageProcess) {
      if (!(await LlamaProcess.checkHealth(this.baseUrl, 3_000))) {
        throw new AppError("RUNTIME_UNAVAILABLE", `외부 임베딩 서버(${this.baseUrl})에 연결할 수 없습니다.`);
      }
      this.state = "ready";
      return;
    }
    if (this.state === "ready" && this.process.running) return;
    this.starting ??= this.launch().finally(() => {
      this.starting = null;
    });
    await this.starting;
  }

  /** 임베딩 llama-server 실행 */
  private async launch(): Promise<void> {
    const config = this.configService.get();
    const paths = this.configService.getPaths();
    this.state = "starting";
    this.lastError = null;
    try {
      const model = this.modelService.getLoadable(this.modelId, "embedding");
      // CPU 빌드를 우선 쓰고, 없으면 CUDA 빌드를 GPU 없이(-ngl 0) 쓴다.
      const cpuExe = llamaServerExecutable(paths.cpuBinDir);
      const executable = fs.existsSync(cpuExe) ? cpuExe : llamaServerExecutable(paths.cudaBinDir);
      if (!fs.existsSync(executable)) {
        throw new AppError("NOT_FOUND", `llama-server 실행 파일이 없습니다: ${executable}`);
      }
      const ctx = Math.min(config.embedding.contextSize, model.maxContext);
      const apiKey = createLlamaApiKey();
      const args = [
        "-m", this.modelService.resolveModelFile(model),
        "--host", config.runtime.host,
        "--port", String(config.embedding.port),
        "--embedding",
        "-c", String(ctx),
        // 임베딩은 입력 전체를 한 번에 처리해야 하므로 배치 크기를 컨텍스트와 같게 둔다.
        "-b", String(ctx),
        "-ub", String(ctx),
        "-ngl", "0",
        "-t", String(config.embedding.threads),
        // 보안: 같은 PC의 웹 페이지가 직접 호출하지 못하도록 실행마다 만든 키로 인증을 건다.
        "--api-key", apiKey,
      ];
      // 키가 로그에 남지 않도록 가린 문자열로 기록한다.
      this.process.appendLog(`[agent] 임베딩 서버 실행: ${path.basename(executable)} ${formatArgsForLog(args)}`);
      this.currentApiKey = apiKey;
      const result = await this.process.start(executable, args, this.baseUrl, config.runtime.loadTimeoutSec * 1_000);
      if (!result.ok) throw new AppError("RUNTIME_UNAVAILABLE", `임베딩 서버 시작 실패: ${result.message}`);
      this.state = "ready";
    } catch (error) {
      this.state = "error";
      this.lastError = errorMessage(error);
      throw error;
    }
  }

  /** 임베딩 서버 종료 */
  async stop(): Promise<void> {
    await this.process.stop();
    this.state = "stopped";
  }

  /**
   * 텍스트 목록 임베딩 (배치 단위로 나눠 요청)
   * @param kind query(검색어) / document(문서 청크) – 모델별 지시문이 달라진다.
   */
  async embed(texts: string[], kind: "query" | "document", signal: AbortSignal): Promise<Float32Array[]> {
    await this.ensureReady();
    const { batchSize, requestTimeoutSec } = this.configService.get().embedding;
    const model = this.model();
    const prefix = kind === "query" ? model.embeddingQueryPrefix : model.embeddingDocumentPrefix;

    const vectors: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize).map((text) => `${prefix}${text}`);
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutSec * 1_000)]);
      vectors.push(...(await this.provider.embed(batch, requestSignal)));
    }
    if (vectors[0]) this.dimensions = vectors[0].length;
    return vectors;
  }
}
