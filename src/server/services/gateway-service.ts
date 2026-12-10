/**
 * GatewayService – IDE용 OpenAI 호환 게이트웨이 (설계서 §11.2 ①, §11.3)
 * =============================================================================
 * VS Code·IntelliJ 확장(Continue, ProxyAI 등)이 "OpenAI 호환 서버"로 이 앱에 접속한다.
 * IDE는 llama-server에 직접 붙지 않고 반드시 이 게이트웨이를 거친다.
 *
 * 처리 순서 (요청 1건)
 *   1. API 키 확인 → 분당 요청 수 확인
 *   2. 모델 준비 확인. 요청 모델 이름(local/fast 등)이 로드된 모델과 다르면
 *      로드된 모델로 대체하고 X-Model-Substituted 헤더로 알린다. (IDE 요청으로 모델을 다시 로드하지 않음)
 *   3. 입력 토큰 추정치가 gateway.maxPromptTokens를 넘으면 거부
 *   4. max_tokens를 설정 상한(llm.maxTokensPerResponse)으로 자른다.
 *   5. 추론 대기열에서 슬롯 획득 (웹 UI와 같은 대기열)
 *   6-A. 네이티브 Tool 모델(또는 Tool 없는 요청): 요청을 llama-server로 그대로 전달(패스스루)
 *   6-B. JSON Schema 모드 모델 + Tool 요청: Tool 호출 변환 후 표준 tool_calls 형식으로 응답
 *        → Gemma 3처럼 네이티브 Tool 템플릿이 없는 모델도 IDE Agent 모드에서 쓸 수 있다.
 *
 * [Phase 2] 가상 Agent 모델 (설계서 §11.2 ②)
 *   model = "agent/docs" | "agent/data" 로 요청하면 서버의 Agent 루프 전체를 실행한다.
 *   - 문서 검색(RAG)·데이터 질의를 서버에서 수행하고 최종 답변 + 출처를 돌려준다.
 *   - 반복·토큰·시간 상한 등 Guardrail이 모두 적용된다.
 *   - 승인이 필요한 Tool(파일 쓰기·쉘)은 IDE 경로에서 제외된다.
 *   - Agent 내부에서 대기열을 쓰므로 게이트웨이는 슬롯을 따로 잡지 않는다(교착 방지).
 *
 * [Phase 3] 사용자·권한·사용량
 *   - API 키로 사용자를 확인하고(ApiKeyService), 모델별로 키의 권한 범위를 검사한다.
 *       local/* 와 실제 모델 ID → models:chat / agent/docs → agent:docs / agent/data → agent:data
 *   - 일일 토큰 한도를 넘은 사용자의 요청은 거부한다.
 *   - 대기열에서 사용자별 공정성을 적용하고, 요청마다 사용량(토큰·지연·상태)을 기록한다.
 *   - 가상 Agent 모델의 토큰은 Agent 실행 기록에 이미 남으므로 사용량에는 0으로 기록한다(이중 집계 방지).
 *
 * 오류는 AppError로 던지고, Controller가 OpenAI 오류 형식으로 바꾼다.
 */
import { createHash, randomUUID } from "node:crypto";
import { apiKeyScopeSchema, type ApiKeyScope, type AuthUser } from "@/shared/schemas/auth";
import type { GatewayUsageRecord } from "../repositories/audit-repository";
import { SYSTEM_ADMIN } from "../workspace";
import type { ModelInfo } from "@/shared/schemas/model";
import { encodeSseData } from "../http/sse";
import { AppError } from "../errors";
import { flattenContent, type ChatCompletionRequest, type GatewayMessage } from "../gateway/openai-schemas";
import { RateLimiter } from "../gateway/rate-limiter";
import { buildJsonModeSchema, parseJsonModeResponse, toJsonModeMessages, toToolCall } from "../llm/json-tool-adapter";
import { estimateTextTokens } from "../llm/token-estimate";
import type { ChatMessage, ToolCall, ToolDefinition } from "../llm/types";
import type { LlmProvider } from "../providers/llm-provider";
import type { InferenceQueue, QueueTicket } from "../queue/inference-queue";
import type { ConfigService } from "./config-service";
import type { AgentEvent, Citation } from "@/shared/types/agent-events";
import type { AgentService, RuntimeReadiness } from "./agent-service";

/** 게이트웨이 응답 (Controller가 HTTP Response로 변환) */
export interface GatewayResult {
  status: number;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array> | string;
}

/** 이 게이트웨이가 노출하는 가상 모델 이름 */
export const VIRTUAL_MODELS = ["local/fast", "local/quality"] as const;
/** [Phase 4] 코드 자동완성 가상 모델 (/v1/completions) */
export const COMPLETION_MODEL = "local/completion";

/** [Phase 2] 가상 Agent 모델 → 업무 모드 */
export const VIRTUAL_AGENTS = { "agent/docs": "docs", "agent/data": "data" } as const;
type VirtualAgentName = keyof typeof VIRTUAL_AGENTS;
const isVirtualAgent = (name: string): name is VirtualAgentName => name in VIRTUAL_AGENTS;

/** [Phase 3] 요청 주체 (API 키로 확인한 사용자와 권한) */
export interface GatewayPrincipal {
  user: AuthUser;
  apiKeyId: string | null;
  scopes: ApiKeyScope[];
  ip: string;
}

/** [Phase 3] 선택 의존성 (테스트에서는 생략 가능) */
export interface GatewayHooks {
  /** Bearer 토큰 → 사용자·권한 (없으면 Phase 1 방식: 설정 파일 키) */
  authenticate?: (token: string | null, ip: string) => Omit<GatewayPrincipal, "ip">;
  /** 일일 토큰 한도 확인 */
  assertWithinQuota?: (user: AuthUser) => void;
  /** 사용량 기록 */
  recordUsage?: (record: GatewayUsageRecord) => void;
}

/** 모든 권한 범위 ([Phase 4] models:completion 포함) */
const ALL_SCOPES: ApiKeyScope[] = [...apiKeyScopeSchema.options];

/**
 * text[start]의 "{"부터 짝이 맞는 "}"까지 잘라 낸다. (문자열 안의 중괄호·이스케이프는 무시)
 * 짝이 맞지 않으면(스트림이 잘린 경우 등) null
 */
function sliceJsonObject(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * 응답 본문(일반 JSON 또는 SSE 스트림 끝부분)에서 토큰 사용량 찾기 – 사용자별 일일 한도 집계에 쓰인다.
 * - 마지막 "usage" 객체부터 거꾸로 찾아 JSON으로 해석한다. → 필드 순서와 무관
 *   (llama.cpp 버전에 따라 completion_tokens가 prompt_tokens보다 먼저 올 수 있다)
 * - 문자열 안의 \"usage\"(모델이 생성한 텍스트)는 앞에 역슬래시가 있으므로 건너뛴다.
 * @returns 찾지 못하면 null (호출하는 쪽이 추정값으로 대체)
 */
export function extractUsage(text: string): { prompt: number; completion: number } | null {
  const pattern = /"usage"\s*:\s*\{/g;
  const starts: number[] = [];
  for (const match of text.matchAll(pattern)) {
    if (match.index > 0 && text[match.index - 1] === "\\") continue;
    starts.push(match.index + match[0].length - 1);
  }
  for (let i = starts.length - 1; i >= 0; i -= 1) {
    const raw = sliceJsonObject(text, starts[i]!);
    if (!raw) continue;
    try {
      const usage = JSON.parse(raw) as { prompt_tokens?: unknown; completion_tokens?: unknown };
      const prompt = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : null;
      const completion = typeof usage.completion_tokens === "number" ? usage.completion_tokens : null;
      if (prompt === null && completion === null) continue;
      return { prompt: Math.max(0, prompt ?? 0), completion: Math.max(0, completion ?? 0) };
    } catch {
      // 깨진 조각이면 그 앞의 usage를 찾는다.
    }
  }
  return null;
}

/**
 * 패스스루로 llama-server에 그대로 넘겨도 되는 OpenAI 요청 필드 (허용 목록)
 * 알 수 없는 필드를 그대로 넘기면 n_predict 같은 llama.cpp 전용 필드로 max_tokens 상한을 우회할 수 있으므로,
 * 생성 길이·슬롯·캐시와 무관한 표준 샘플링/형식 필드만 골라 전달한다.
 *   제외 예) n_predict, max_completion_tokens(→ max_tokens로 통합), n(응답 여러 개 = 토큰 배수),
 *           id_slot·cache_prompt(게이트웨이가 정함), n_keep, n_probs, grammar 등
 */
const PASSTHROUGH_FIELDS = [
  "messages",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "stream",
  "stop",
  "top_p",
  "top_k",
  "min_p",
  "seed",
  "presence_penalty",
  "frequency_penalty",
  "repeat_penalty",
  "response_format",
  "logit_bias",
  "logprobs",
  "top_logprobs",
] as const;

/**
 * 패스스루 요청 본문 만들기 (순수 함수 – 단위 테스트 대상)
 * 허용 목록의 필드만 복사하고, 생성 길이(max_tokens)·온도·슬롯은 항상 게이트웨이 값으로 덮어쓴다.
 * @param maxTokens 서버 상한(llm.maxTokensPerResponse)으로 이미 자른 값
 */
export function buildPassthroughBody(
  request: ChatCompletionRequest,
  options: { maxTokens: number; temperature: number; slotId: number },
): Record<string, unknown> {
  const source = request as Record<string, unknown>;
  const body: Record<string, unknown> = {};
  for (const field of PASSTHROUGH_FIELDS) {
    if (source[field] !== undefined) body[field] = source[field];
  }
  return {
    ...body,
    // llama-server는 로드된 모델 1개만 쓰므로 model 값은 식별용이다.
    model: "local",
    // max_completion_tokens는 llama-server 버전에 따라 모를 수 있어 상한을 적용한 max_tokens로 통일한다.
    max_tokens: options.maxTokens,
    temperature: options.temperature,
    cache_prompt: true,
    id_slot: options.slotId,
    // 스트리밍이면 마지막 청크에 사용량을 받아 일일 한도에 집계한다.
    ...(request.stream ? { stream_options: { include_usage: true } } : {}),
  };
}

export class GatewayService {
  private readonly rateLimiter = new RateLimiter();

  constructor(
    private readonly configService: ConfigService,
    private readonly runtime: RuntimeReadiness & { getActiveModel(): ModelInfo | null },
    private readonly provider: LlmProvider,
    private readonly queue: InferenceQueue,
    private readonly agentService: AgentService,
    private readonly hooks: GatewayHooks = {},
  ) {}

  // ---------------------------------------------------------------------------
  // 인증·요청 수 제한
  // ---------------------------------------------------------------------------

  /**
   * 요청 인증. Authorization: Bearer <키>
   * @param ip 접속자 IP (요청 수 집계·사용량 기록)
   * @param bucket 요청 수를 셀 묶음. 코드 자동완성(/v1/completions)은 글자를 입력할 때마다 요청하므로
   *               채팅·IDE Agent·MCP와 따로 센다(completion.maxRequestsPerMinute). 자동완성이 많아도
   *               같은 키의 채팅 요청이 429로 막히지 않는다.
   * @returns 요청 주체 (사용자·권한)
   */
  authorize(authorizationHeader: string | null, ip: string, bucket: "default" | "completion" = "default"): GatewayPrincipal {
    const { gateway, completion } = this.configService.get();
    if (!gateway.enabled) throw new AppError("NOT_FOUND", "IDE 게이트웨이가 꺼져 있습니다(설정 gateway.enabled).");

    const token = authorizationHeader?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || null;
    let principal: Omit<GatewayPrincipal, "ip">;
    if (this.hooks.authenticate) {
      principal = this.hooks.authenticate(token, ip);
    } else {
      // Phase 1 방식: 설정 파일의 키 해시와 비교 (테스트·단독 사용)
      if (gateway.requireApiKey) {
        const hash = createHash("sha256").update(token ?? "").digest("hex");
        if (!token || !gateway.apiKeySha256.includes(hash)) {
          throw new AppError("UNAUTHORIZED", "API 키가 없거나 올바르지 않습니다.");
        }
      }
      principal = { user: SYSTEM_ADMIN, apiKeyId: null, scopes: ALL_SCOPES };
    }

    // API 키가 있으면 키 기준, 없으면 IP 기준으로 요청 수를 센다.
    const subject = token ? `key:${createHash("sha256").update(token).digest("hex").slice(0, 16)}` : `ip:${ip}`;
    const rateKey = `${bucket}:${subject}`;
    const limit = bucket === "completion" ? completion.maxRequestsPerMinute : gateway.maxRequestsPerMinute;
    const verdict = this.rateLimiter.hit(rateKey, limit);
    if (!verdict.allowed) {
      throw new AppError("RATE_LIMITED", `요청이 너무 많습니다. ${verdict.retryAfterSec}초 뒤에 다시 시도하세요.`, {
        retryAfterSec: verdict.retryAfterSec,
      });
    }
    return { ...principal, ip };
  }

  /** 기본 주체 (authorize를 거치지 않은 내부 호출·테스트) */
  private defaultPrincipal(): GatewayPrincipal {
    return { user: SYSTEM_ADMIN, apiKeyId: null, scopes: ALL_SCOPES, ip: "127.0.0.1" };
  }

  /** 권한 범위 확인 */
  requireScope(principal: GatewayPrincipal, scope: ApiKeyScope): void {
    if (!principal.scopes.includes(scope)) {
      throw new AppError("POLICY_VIOLATION", `이 API 키에는 '${scope}' 권한이 없습니다.`);
    }
  }

  /** 사용량 기록 (실패해도 응답에는 영향 없음) */
  record(principal: GatewayPrincipal, fields: Omit<GatewayUsageRecord, "userId" | "apiKeyId" | "ip">): void {
    try {
      this.hooks.recordUsage?.({ ...fields, userId: principal.user.id, apiKeyId: principal.apiKeyId, ip: principal.ip });
    } catch (error) {
      console.error("[gateway] 사용량 기록 실패:", error);
    }
  }

  // ---------------------------------------------------------------------------
  // GET /v1/models
  // ---------------------------------------------------------------------------

  listModels(): { object: "list"; data: { id: string; object: "model"; owned_by: string; created: number }[] } {
    const active = this.runtime.getActiveModel();
    const config = this.configService.get();
    const agents = config.mcp.exposeVirtualAgents ? Object.keys(VIRTUAL_AGENTS) : [];
    // [Phase 4] 코드 자동완성이 켜져 있으면 local/completion도 알린다.
    const completion = config.completion.enabled ? [COMPLETION_MODEL] : [];
    const ids: string[] = [...VIRTUAL_MODELS, ...agents, ...completion, ...(active ? [active.id] : [])];
    const created = Math.floor(Date.now() / 1000);
    return { object: "list", data: ids.map((id) => ({ id, object: "model", owned_by: "local-ai-agent", created })) };
  }

  // ---------------------------------------------------------------------------
  // POST /v1/chat/completions
  // ---------------------------------------------------------------------------

  async chatCompletions(
    request: ChatCompletionRequest,
    signal: AbortSignal,
    principal: GatewayPrincipal = this.defaultPrincipal(),
  ): Promise<GatewayResult> {
    const config = this.configService.get();
    this.hooks.assertWithinQuota?.(principal.user);
    if (isVirtualAgent(request.model)) {
      if (!config.mcp.exposeVirtualAgents) throw new AppError("NOT_FOUND", `가상 Agent 모델이 꺼져 있습니다: ${request.model}`);
      const mode = VIRTUAL_AGENTS[request.model];
      this.requireScope(principal, mode === "docs" ? "agent:docs" : "agent:data");
      return this.virtualAgent(request, mode, signal, principal);
    }
    this.requireScope(principal, "models:chat");
    const model = await this.runtime.ensureReady();
    const startedAt = Date.now();
    const usageBase = { endpoint: "/v1/chat/completions", requestedModel: request.model, actualModel: model.id };

    const headers: Record<string, string> = { "X-Model-Id": model.id };
    if (request.model !== model.id && !(VIRTUAL_MODELS as readonly string[]).includes(request.model)) {
      headers["X-Model-Substituted"] = `${request.model} -> ${model.id}`;
    } else if ((VIRTUAL_MODELS as readonly string[]).includes(request.model)) {
      // 가상 모델이 가리키는 실제 모델과 로드된 모델이 다르면 대체 사실을 알린다.
      const wanted = request.model === "local/fast" ? config.llm.fastModelId : config.llm.qualityModelId;
      if (wanted !== model.id) headers["X-Model-Substituted"] = `${request.model}(${wanted}) -> ${model.id}`;
    }

    // 입력 토큰 사전 검사 (추정치)
    const promptText = request.messages.map((m) => flattenContent(m.content)).join("\n");
    const toolText = request.tools ? JSON.stringify(request.tools) : "";
    const estimated = estimateTextTokens(promptText) + estimateTextTokens(toolText) + request.messages.length * 6;
    if (estimated > config.gateway.maxPromptTokens) {
      throw new AppError(
        "VALIDATION_ERROR",
        `입력이 너무 깁니다(추정 ${estimated}토큰 > 상한 ${config.gateway.maxPromptTokens}토큰). 컨텍스트를 줄이세요.`,
      );
    }

    const requested = request.max_completion_tokens ?? request.max_tokens ?? config.llm.maxTokensPerResponse;
    const maxTokens = Math.min(requested, config.llm.maxTokensPerResponse);
    const temperature = request.temperature ?? config.llm.temperature;

    // 대기열 (웹 UI와 공유)
    const ticket = await this.queue.acquire(signal, config.queue.maxWaitSec * 1_000, undefined, {
      userId: principal.user.id,
      priority: "interactive",
    });
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(config.llm.requestTimeoutSec * 1_000)]);
    /** 응답이 끝나면 사용량 기록 */
    const onDone = (status: number, text: string) => {
      // 사용량을 찾지 못했는데 성공(또는 생성 도중 취소) 응답이면 입력 토큰 추정치라도 집계한다. (0으로 기록되어 한도를 우회하지 않도록)
      const counted = (status >= 200 && status < 300) || status === 499;
      const usage = extractUsage(text) ?? { prompt: counted ? estimated : 0, completion: 0 };
      this.record(principal, {
        ...usageBase,
        promptTokens: usage.prompt,
        completionTokens: usage.completion,
        durationMs: Date.now() - startedAt,
        status,
      });
    };

    const useJsonAdapter = model.toolCallMode === "json_schema" && (request.tools?.length ?? 0) > 0;
    try {
      return useJsonAdapter
        ? await this.jsonModeCompletion(request, model, maxTokens, temperature, ticket, requestSignal, headers, onDone)
        : await this.passthrough(request, maxTokens, temperature, ticket, requestSignal, headers, onDone);
    } catch (error) {
      ticket.release();
      this.record(principal, { ...usageBase, promptTokens: 0, completionTokens: 0, durationMs: Date.now() - startedAt, status: 500 });
      throw error;
    }
  }

  /**
   * 6-A. 패스스루: 요청을 llama-server로 그대로 전달하고 응답을 그대로 돌려준다.
   * 스트리밍이면 응답 스트림이 끝나거나 클라이언트가 끊을 때 슬롯을 반납한다.
   */
  private async passthrough(
    request: ChatCompletionRequest,
    maxTokens: number,
    temperature: number,
    ticket: QueueTicket,
    signal: AbortSignal,
    headers: Record<string, string>,
    onDone: (status: number, text: string) => void,
  ): Promise<GatewayResult> {
    // 허용 목록의 필드만 전달하고 max_tokens 상한은 항상 적용한다. (n_predict 등으로 우회 방지)
    const body = buildPassthroughBody(request, { maxTokens, temperature, slotId: ticket.slotId });

    const response = await this.provider.forwardChatCompletion(body, signal).catch((error: unknown) => {
      throw new AppError("RUNTIME_UNAVAILABLE", `llama-server에 연결할 수 없습니다: ${(error as Error).message}`);
    });
    const contentType = response.headers.get("content-type") ?? "application/json";

    if (!request.stream || !response.body) {
      const text = await response.text();
      ticket.release();
      onDone(response.status, text);
      return { status: response.status, headers: { ...headers, "Content-Type": contentType }, body: text };
    }

    // 스트림을 감싸 종료·취소 시 슬롯을 반납한다. 사용량은 마지막 청크의 usage에서 읽는다.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let tail = "";
    const status = response.status;
    /**
     * 슬롯 반납·사용량 기록은 정확히 한 번만 한다.
     * IDE가 스트림을 끊으면 cancel()이 먼저 499로 기록하고, 대기 중이던 read()가 done으로 끝나거나
     * 이미 닫힌 controller에 close/enqueue하다 오류가 나도 다시 기록하지 않는다(일일 한도 이중 집계 방지).
     */
    let finished = false;
    const finish = (finalStatus: number): boolean => {
      if (finished) return false;
      finished = true;
      ticket.release();
      onDone(finalStatus, tail);
      return true;
    };
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (finished) return;
        try {
          const { value, done } = await reader.read();
          // 읽는 동안 취소되었으면 controller에 손대지 않는다(이미 닫힘).
          if (finished) return;
          if (done) {
            finish(status);
            controller.close();
            return;
          }
          // 사용량은 마지막 청크에 있으므로 끝부분 8KB만 보관한다.
          tail = (tail + decoder.decode(value, { stream: true })).slice(-8_192);
          controller.enqueue(value);
        } catch (error) {
          if (finish(500)) controller.error(error);
        }
      },
      async cancel() {
        finish(499);
        await reader.cancel().catch(() => undefined);
      },
    });
    return {
      status: response.status,
      headers: { ...headers, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
      body: stream,
    };
  }

  /**
   * [Phase 2] 가상 Agent 모델 실행 – 서버 Agent 루프를 돌리고 최종 답변을 OpenAI 형식으로 돌려준다.
   * 스트리밍 요청이면 처리 중에는 keep-alive 주석을 보내 IDE 타임아웃을 막고, 끝나면 답변을 보낸다.
   * (Agent 중간 과정의 텍스트는 최종 답변과 다를 수 있어 그대로 흘려보내지 않는다)
   */
  private async virtualAgent(
    request: ChatCompletionRequest,
    mode: "docs" | "data",
    signal: AbortSignal,
    principal: GatewayPrincipal,
  ): Promise<GatewayResult> {
    const startedAt = Date.now();
    // Agent 실행 토큰은 runs에 기록되므로 여기서는 요청 사실만 남긴다(이중 집계 방지).
    const recordDone = (status: number) =>
      this.record(principal, {
        endpoint: "/v1/chat/completions",
        requestedModel: request.model,
        actualModel: `agent/${mode}`,
        promptTokens: 0,
        completionTokens: 0,
        durationMs: Date.now() - startedAt,
        status,
      });
    // IDE 대화 기록 → 사용자 질문·답변만 (system·tool 메시지는 서버 Agent가 자체 구성)
    const messages = request.messages
      .filter((m): m is GatewayMessage & { role: "user" | "assistant" } => m.role === "user" || m.role === "assistant")
      .map((m) => ({ role: m.role, content: flattenContent(m.content) }))
      .filter((m) => m.content.trim().length > 0);
    if (messages.at(-1)?.role !== "user") {
      throw new AppError("VALIDATION_ERROR", "마지막 메시지는 사용자 질문이어야 합니다.");
    }

    const events = this.agentService.run({ messages: messages.slice(-20), mode }, signal, { channel: "ide", user: principal.user });
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const model = `agent/${mode}`;
    const headers = { "X-Model-Id": model };

    /** 이벤트를 끝까지 읽어 최종 결과를 얻는다. */
    const finish = async (onProgress?: () => void) => {
      let finished: Extract<AgentEvent, { type: "run_finished" }> | null = null;
      for await (const event of events) {
        if (event.type === "run_finished") finished = event;
        else onProgress?.();
      }
      if (!finished) throw new AppError("INTERNAL_ERROR", "Agent 실행 결과를 받지 못했습니다.");
      if (finished.stopReason === "error" && !finished.finalAnswer) {
        throw new AppError("UPSTREAM_ERROR", finished.errorMessage ?? "Agent 실행 중 오류가 발생했습니다.");
      }
      const content = (finished.finalAnswer || "(답변을 만들지 못했습니다)") + formatSources(finished.citations);
      const usage = {
        prompt_tokens: finished.stats.promptTokens,
        completion_tokens: finished.stats.completionTokens,
        total_tokens: finished.stats.totalTokens,
      };
      return { content, usage, stopReason: finished.stopReason };
    };

    if (!request.stream) {
      let result;
      try {
        result = await finish();
      } catch (error) {
        recordDone(500);
        throw error;
      }
      recordDone(200);
      return {
        status: 200,
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          id,
          object: "chat.completion",
          created,
          model,
          choices: [{ index: 0, message: { role: "assistant", content: result.content }, finish_reason: "stop" }],
          usage: result.usage,
        }),
      };
    }

    const base = { id, object: "chat.completion.chunk", created, model };
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let lastPing = 0;
        try {
          controller.enqueue(encodeSseData({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }));
          const result = await finish(() => {
            // 진행 중 표시: 5초마다 SSE 주석 (클라이언트는 무시)
            if (Date.now() - lastPing > 5_000) {
              lastPing = Date.now();
              controller.enqueue(encoder.encode(": agent-working\n\n"));
            }
          });
          // 답변을 적당한 크기로 나눠 보낸다.
          for (let i = 0; i < result.content.length; i += 200) {
            controller.enqueue(
              encodeSseData({ ...base, choices: [{ index: 0, delta: { content: result.content.slice(i, i + 200) }, finish_reason: null }] }),
            );
          }
          controller.enqueue(encodeSseData({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: result.usage }));
          controller.enqueue(encodeSseData("[DONE]"));
          recordDone(200);
        } catch (error) {
          recordDone(500);
          const message = error instanceof Error ? error.message : String(error);
          controller.enqueue(encodeSseData({ error: { message, type: "server_error" } }));
        } finally {
          controller.close();
        }
      },
    });
    return {
      status: 200,
      headers: { ...headers, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
      body: stream,
    };
  }

  /**
   * 6-B. JSON Schema 모드 변환: 표준 tools 요청 → JSON 강제 응답 → 표준 tool_calls 응답
   */
  private async jsonModeCompletion(
    request: ChatCompletionRequest,
    model: ModelInfo,
    maxTokens: number,
    temperature: number,
    ticket: QueueTicket,
    signal: AbortSignal,
    headers: Record<string, string>,
    onDone: (status: number, text: string) => void,
  ): Promise<GatewayResult> {
    const tools: ToolDefinition[] = (request.tools ?? []).map((tool) => ({
      type: "function",
      function: {
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
      },
    }));
    const messages = toJsonModeMessages(request.messages.map(toChatMessage), tools);

    let result;
    try {
      result = await this.provider.chat({
        messages,
        jsonSchema: buildJsonModeSchema(tools),
        maxTokens,
        temperature,
        slotId: ticket.slotId,
        signal,
      });
    } finally {
      ticket.release();
    }

    const parsed = parseJsonModeResponse(result.content);
    let content: string | null = null;
    let toolCalls: ToolCall[] = [];
    if (parsed.kind === "tool_call") {
      toolCalls = [toToolCall(parsed, `call_${randomUUID().slice(0, 8)}`)];
    } else if (parsed.kind === "final") {
      content = parsed.content;
    } else {
      // 형식이 깨진 경우(응답 잘림 등): 원문을 그대로 텍스트로 돌려준다.
      content = result.content;
    }
    const finishReason = toolCalls.length > 0 ? "tool_calls" : (result.finishReason ?? "stop");
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const usage = {
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      total_tokens: result.usage.promptTokens + result.usage.completionTokens,
    };
    onDone(200, JSON.stringify(usage));

    if (!request.stream) {
      return {
        status: 200,
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          id,
          object: "chat.completion",
          created,
          model: model.id,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
              finish_reason: finishReason,
            },
          ],
          usage,
        }),
      };
    }

    // 스트리밍 요청이면 완성된 결과를 OpenAI 청크 형식으로 나눠 보낸다.
    const base = { id, object: "chat.completion.chunk", created, model: model.id };
    const chunks: unknown[] = [
      { ...base, choices: [{ index: 0, delta: { role: "assistant", content: content ?? "" }, finish_reason: null }] },
    ];
    if (toolCalls.length > 0) {
      chunks.push({
        ...base,
        choices: [
          {
            index: 0,
            delta: { tool_calls: toolCalls.map((call, index) => ({ index, ...call })) },
            finish_reason: null,
          },
        ],
      });
    }
    chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage });

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encodeSseData(chunk));
        controller.enqueue(encodeSseData("[DONE]"));
        controller.close();
      },
    });
    return {
      status: 200,
      headers: { ...headers, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
      body: stream,
    };
  }
}

/** 출처 목록을 답변 끝에 붙일 텍스트로 */
function formatSources(citations: Citation[]): string {
  if (citations.length === 0) return "";
  const lines = citations.map((c) => {
    const pages = c.pageFrom === c.pageTo ? `${c.pageFrom}쪽` : `${c.pageFrom}~${c.pageTo}쪽`;
    return `[${c.n}] ${c.documentName} (${c.collectionName}) ${pages}${c.ocr ? " · OCR" : ""}`;
  });
  return `\n\n---\n출처\n${lines.join("\n")}`;
}

/** 게이트웨이 메시지 → 내부 ChatMessage (developer 역할은 system으로 취급) */
function toChatMessage(message: GatewayMessage): ChatMessage {
  const content = flattenContent(message.content);
  switch (message.role) {
    case "system":
    case "developer":
      return { role: "system", content };
    case "user":
      return { role: "user", content };
    case "assistant":
      return {
        role: "assistant",
        content: content || null,
        ...(message.tool_calls
          ? {
              tool_calls: message.tool_calls.map((call) => ({
                id: call.id,
                type: "function" as const,
                function: call.function,
              })),
            }
          : {}),
      };
    case "tool":
      return {
        role: "tool",
        tool_call_id: message.tool_call_id ?? "",
        ...(message.name ? { name: message.name } : {}),
        content,
      };
  }
}
