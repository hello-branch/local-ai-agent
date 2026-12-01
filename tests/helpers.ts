/**
 * 테스트 공용 도우미
 * =============================================================================
 * - FakeProvider: 정해진 각본대로 응답하는 가짜 LLM. 실제 llama-server 없이 Agent 루프를 검증한다.
 * - FakeEmbeddingProvider: 글자 3-gram 해시로 만든 결정적 벡터. 비슷한 문장은 비슷한 벡터가 된다.
 * - FakeOcrEngine: 정해진 텍스트·신뢰도를 돌려주는 가짜 OCR
 * - createTestServices(): 메모리 DB·가짜 Provider로 서비스 묶음을 만든다. (컨테이너와 같은 연결 구조)
 * - collect(): AgentService 이벤트 스트림을 배열로 모은다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelEntry, ModelInfo } from "@/shared/schemas/model";
import type { AgentEvent } from "@/shared/types/agent-events";
import { AppDatabase } from "@/server/db/database";
import type { OcrEngine, OcrResult } from "@/server/documents/ocr/ocr-engine";
import type { ChatResult } from "@/server/llm/types";
import { normalizeVector, type EmbeddingProvider } from "@/server/providers/embedding-provider";
import type { ChatRequest, LlmProvider } from "@/server/providers/llm-provider";
import { InferenceQueue } from "@/server/queue/inference-queue";
import { InMemoryConfigRepository } from "@/server/repositories/config-repository";
import { DocumentRepository } from "@/server/repositories/document-repository";
import { InMemoryModelRepository } from "@/server/repositories/model-repository";
import { InMemoryRunRepository } from "@/server/repositories/run-repository";
import { toAuthUser, UserRepository } from "@/server/repositories/user-repository";
import { AgentService } from "@/server/services/agent-service";
import { ApprovalService } from "@/server/services/approval-service";
import { ConfigService } from "@/server/services/config-service";
import { DocumentService } from "@/server/services/document-service";
import { EmbeddingService } from "@/server/services/embedding-service";
import { ModelService } from "@/server/services/model-service";
import { OcrService } from "@/server/services/ocr-service";
import { SearchService } from "@/server/services/search-service";
import { ToolService } from "@/server/services/tool-service";

/** 각본 1단계: 요청을 보고 결과를 만든다. */
export type ScriptStep = (request: ChatRequest) => Partial<ChatResult> | Promise<Partial<ChatResult>>;

/** 각본대로 응답하는 가짜 LLM Provider */
export class FakeProvider implements LlmProvider {
  /** 받은 요청 기록 (검증용) */
  readonly requests: ChatRequest[] = [];
  private index = 0;

  constructor(private readonly steps: ScriptStep[]) {}

  async chat(request: ChatRequest, onDelta?: (text: string) => void): Promise<ChatResult> {
    this.requests.push(request);
    // 각본이 끝나면 마지막 단계를 반복한다. (반복 상한 테스트용)
    const step = this.steps[Math.min(this.index, this.steps.length - 1)]!;
    this.index += 1;
    const partial = await step(request);
    const result: ChatResult = {
      content: partial.content ?? "",
      toolCalls: partial.toolCalls ?? [],
      finishReason: partial.finishReason ?? "stop",
      usage: partial.usage ?? { promptTokens: 100, completionTokens: 20, estimated: false },
      tokensPerSec: partial.tokensPerSec ?? 30,
    };
    if (result.content) onDelta?.(result.content);
    return result;
  }

  async forwardChatCompletion(): Promise<Response> {
    return new Response("{}", { status: 200 });
  }

  async health(): Promise<boolean> {
    return true;
  }
}

/** 글자 3-gram 해시 기반 가짜 임베딩 (128차원) */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  calls = 0;
  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls += 1;
    return texts.map((text) => {
      const vector = new Float32Array(128);
      const clean = text.replace(/\s+/g, " ").toLowerCase();
      for (let i = 0; i + 3 <= clean.length; i += 1) {
        let hash = 0;
        for (const ch of clean.slice(i, i + 3)) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
        vector[hash % 128]! += 1;
      }
      return normalizeVector(vector);
    });
  }
}

/** 정해진 결과를 돌려주는 가짜 OCR */
export class FakeOcrEngine implements OcrEngine {
  calls = 0;
  constructor(
    private readonly result: OcrResult = { text: "스캔 문서 본문입니다. 연차휴가는 15일이다.", confidence: 91 },
    private readonly unavailable: string | null = null,
  ) {}
  async checkAvailable(): Promise<string | null> {
    return this.unavailable;
  }
  async recognize(): Promise<OcrResult> {
    this.calls += 1;
    return this.result;
  }
}

/** 테스트용 모델 정보 */
export function testModel(toolCallMode: "native" | "json_schema" = "native"): ModelInfo {
  return {
    id: "test-model",
    displayName: "테스트 모델",
    kind: "chat",
    file: "test.gguf",
    vendor: "Test",
    vendorCountry: "US",
    baseModel: "test/base",
    license: "apache-2.0",
    quantization: "Q4_K_M",
    paramsB: 1,
    layerCount: 10,
    maxContext: 8192,
    toolCallMode,
    embeddingQueryPrefix: "",
    embeddingDocumentPrefix: "",
    enabled: true,
    policyPassed: true,
    policyViolations: [],
    fileExists: true,
    fileSizeBytes: 1,
  };
}

/** 테스트 등록 임베딩 모델 */
const testEmbeddingModel: ModelEntry = {
  id: "test-embedding",
  displayName: "테스트 임베딩",
  kind: "embedding",
  file: "embed.gguf",
  vendor: "Test",
  vendorCountry: "US",
  baseModel: "test/embed",
  license: "apache-2.0",
  quantization: "Q8_0",
  paramsB: 0.3,
  layerCount: 12,
  maxContext: 2048,
  toolCallMode: "native",
  embeddingQueryPrefix: "q: ",
  embeddingDocumentPrefix: "d: ",
  enabled: true,
};

/** Tool 호출 생성 도우미 */
export function toolCall(name: string, args: Record<string, unknown>, id = `call_${name}`) {
  return { id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } };
}

/** 객체 깊은 병합 (테스트 설정 덮어쓰기) */
function deepMerge(base: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const current = result[key];
    result[key] =
      value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object" && !Array.isArray(current)
        ? deepMerge(current as Record<string, unknown>, value as Record<string, unknown>)
        : value;
  }
  return result;
}

/** 테스트마다 새 임시 폴더 (문서 원본·백업 보관) */
export function tempDir(prefix = "laa-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 서비스 묶음 생성 */
export function createTestServices(
  options: {
    steps?: ScriptStep[];
    toolCallMode?: "native" | "json_schema";
    config?: Record<string, unknown>;
    ocr?: FakeOcrEngine;
  } = {},
) {
  const scratch = tempDir();
  const baseConfig = {
    paths: {
      databaseFile: ":memory:",
      documentsDir: path.join(scratch, "documents"),
      backupsDir: path.join(scratch, "backups"),
    },
    embedding: { modelId: "test-embedding", manageProcess: false },
  };
  const configService = new ConfigService(new InMemoryConfigRepository(deepMerge(baseConfig, options.config ?? {})));
  const modelService = new ModelService(new InMemoryModelRepository([testEmbeddingModel]), configService);

  const database = new AppDatabase(":memory:");
  const documentRepository = new DocumentRepository(database);
  // [Phase 3] 컬렉션 소유자 외래 키가 실제 사용자를 가리키도록 관리자 계정을 만든다.
  const userRepository = new UserRepository(database);
  userRepository.create({ id: "admin-id", username: "admin", displayName: "관리자", passwordHash: null, role: "admin", dailyTokenQuota: null });
  const admin = toAuthUser(userRepository.findById("admin-id")!);
  const embeddingProvider = new FakeEmbeddingProvider();
  const embeddingService = new EmbeddingService(configService, modelService, embeddingProvider);
  // 외부 서버 연결 확인을 건너뛰도록 준비 완료로 간주
  embeddingService.ensureReady = async () => undefined;
  const ocrEngine = options.ocr ?? new FakeOcrEngine();
  const ocrService = new OcrService(configService, ocrEngine);
  const searchService = new SearchService(configService, documentRepository, embeddingService);
  const documentService = new DocumentService(configService, documentRepository, ocrService, embeddingService, searchService);

  const toolService = new ToolService(configService, { search: searchService, documents: documentService });
  const provider = new FakeProvider(options.steps ?? [() => ({ content: "끝" })]);
  const queue = new InferenceQueue(1);
  const runRepository = new InMemoryRunRepository();
  const approvalService = new ApprovalService();
  const model = testModel(options.toolCallMode);
  const agent = new AgentService(
    configService,
    { ensureReady: async () => model },
    toolService,
    provider,
    queue,
    runRepository,
    approvalService,
  );
  return {
    admin,
    database,
    userRepository,
    scratch,
    configService,
    toolService,
    provider,
    queue,
    runRepository,
    agent,
    approvalService,
    documentService,
    documentRepository,
    searchService,
    embeddingProvider,
    ocrEngine,
  };
}

/** 이벤트 스트림을 모두 모은다. */
export async function collect(events: AsyncIterable<AgentEvent>, onEvent?: (event: AgentEvent) => void): Promise<AgentEvent[]> {
  const list: AgentEvent[] = [];
  for await (const event of events) {
    list.push(event);
    onEvent?.(event);
  }
  return list;
}

/** 마지막 run_finished 이벤트 */
export function finished(events: AgentEvent[]) {
  const last = events.at(-1);
  if (last?.type !== "run_finished") throw new Error("마지막 이벤트가 run_finished가 아닙니다.");
  return last;
}
