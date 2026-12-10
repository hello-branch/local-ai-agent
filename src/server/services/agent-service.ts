/**
 * AgentService – Agent 루프 (설계서 §5.1)
 * =============================================================================
 * 사용자 질문을 받아 "LLM 호출 → Tool 실행 → 결과 전달"을 반복하며 답을 만든다.
 * 실행 과정은 AgentEvent 스트림으로 내보내 웹 UI가 실시간으로 보여 준다.
 *
 * 한 번의 반복(iteration)
 *   1. Guardrail 사전 검사 (반복·토큰·시간 상한)       → 걸리면 gracefulStop 요약 후 종료
 *   2. 컨텍스트 구성 (시스템 + 대화 기록 + 이번 실행 메시지, 넘치면 줄임)
 *   3. 추론 대기열에서 슬롯 획득 (대기 시간은 실행 시간에서 제외)
 *   4. LLM 호출 (네이티브 Tool 호출 또는 JSON Schema 모드)
 *   5. 응답 해석
 *        - 최종 답변이면 종료
 *        - Tool 호출이면: 호출 수 상한·반복 감지 확인 → 실행 → 결과를 대화에 추가 → 다음 반복
 *
 * 중단 처리
 *   - 사용자 중지(연결 끊김)     → cancelled. 요약 없이 바로 종료
 *   - 실행 시간 초과(RunGuard)    → timeout. gracefulStop이면 추가 시간을 주고 요약
 *   - 대기열 시간 초과            → queue_timeout
 *   - llama-server 오류 등        → error
 *
 * 종료 시 실행 기록(RunRepository)을 남긴다.
 *
 * [Phase 3] 사용자
 *   - 실행마다 사용자(AuthUser)가 있고, 작업 폴더·컬렉션 권한·쉘 역할·대기열 공정성에 쓰인다.
 *   - 다중 사용자 모드에서 사용자별 동시 실행 수(users.maxConcurrentRunsPerUser)를 제한한다.
 *   - 일일 토큰 한도를 넘었으면 시작하지 않는다.
 *   - 실행 상한은 요청값 → 사용자 개인 기본값 → 관리자 정책 순으로 정한다(잠금 항목은 정책 값).
 */
import { randomUUID } from "node:crypto";
import type { AgentMode, RunRequest } from "@/shared/schemas/agent";
import type { ModelInfo } from "@/shared/schemas/model";
import {
  STOP_REASON_LABELS,
  type AgentEvent,
  type ApprovalDecision,
  type Citation,
  type EffectiveLimits,
  type StopReason,
} from "@/shared/types/agent-events";
import { CitationRegistry } from "../agent/citation-registry";
import { buildFormatRetryPrompt, buildGracefulStopPrompt, buildSystemPrompt, LOOP_WARNING_MESSAGE } from "../agent/prompts";
import { fitToContext } from "../agent/context-window";
import {
  applyCompression,
  buildCompressionMessages,
  compressionSchema,
  createRecallTool,
  parseCompression,
  planCompression,
  RECALL_TOOL_NAME,
  ToolResultArchive,
} from "../agent/context-compressor";
import { estimatePromptTokens } from "../llm/token-estimate";
import { AsyncEventChannel } from "../agent/event-channel";
import { LoopDetector } from "../agent/loop-detector";
import { RunGuard, WALL_TIMEOUT_REASON } from "../agent/run-guard";
import { AppError, errorMessage, isAppError } from "../errors";
import {
  buildJsonModeSchema,
  parseJsonModeResponse,
  safeParseJson,
  toJsonModeMessages,
  toToolCall,
} from "../llm/json-tool-adapter";
import type { ChatMessage, ChatResult, JsonSchema, ToolCall, ToolDefinition } from "../llm/types";
import type { LlmProvider } from "../providers/llm-provider";
import type { InferenceQueue, QueuePriority } from "../queue/inference-queue";
import type { RunRepository, ToolAuditRecord } from "../repositories/run-repository";
import type { ApprovalSpec, RegisteredTool, ToolChannel } from "../tools/types";
import type { ApprovalService } from "./approval-service";
import type { AuthUser } from "@/shared/schemas/auth";
import type { RunLimitsOverride } from "@/shared/schemas/config";
import { normalizeWorkDir, SYSTEM_ADMIN } from "../workspace";
import type { ConfigService } from "./config-service";
import type { ToolRunScope, ToolService } from "./tool-service";

/** 런타임 의존성 (테스트에서 가짜 구현을 넣을 수 있도록 필요한 메서드만 정의) */
export interface RuntimeReadiness {
  ensureReady(): Promise<ModelInfo>;
}

/** gracefulStop 요약을 시도할 종료 사유 */
const SUMMARIZABLE: ReadonlySet<StopReason> = new Set<StopReason>([
  "max_iterations",
  "max_total_tokens",
  "max_generated_tokens",
  "max_tool_calls",
  "timeout",
  "loop_detected",
  "invalid_tool_calls",
]);

/** 모델이 인자를 잘못 만든 것으로 보는 Tool 오류 코드 (자가 교정 재시도 대상) */
const INVALID_CALL_CODES = new Set(["INVALID_JSON", "INVALID_ARGUMENTS", "UNKNOWN_TOOL", "TOOL_DISABLED"]);

/** 사용자 중지로 중단될 때 signal.reason 값 */
export const USER_CANCEL_REASON = "user_cancelled";

/** 실행 1건 동안 공유하는 상태 */
interface RunState {
  runId: string;
  startedAt: Date;
  mode: AgentMode;
  model: ModelInfo;
  limits: EffectiveLimits;
  guard: RunGuard;
  /** 사용자 중지 신호 */
  userSignal: AbortSignal;
  /** 사용자 중지 + 실행 시간 초과 */
  runSignal: AbortSignal;
  events: AsyncEventChannel<AgentEvent>;
  system: ChatMessage;
  history: ChatMessage[];
  /** 이번 질문 + 이번 실행에서 쌓인 assistant/tool 메시지 */
  work: ChatMessage[];
  tools: RegisteredTool[];
  toolDefinitions: ToolDefinition[];
  audit: ToolAuditRecord[];
  /** 마지막으로 모델이 생성한 텍스트 (중지 시 부분 답변으로 사용) */
  lastText: string;
  /** [Phase 2] 요청 경로 (web: 웹 UI / ide: IDE 가상 Agent 모델) */
  channel: ToolChannel;
  /** [Phase 2] 채팅 세션 ID ("이 세션 동안 허용" 승인 범위) */
  sessionId: string | null;
  /** [Phase 2] 인용 번호 관리 */
  citations: CitationRegistry;
  /** [Phase 2] Tool 실행 범위 (중단 신호·인용·승인 함수) */
  toolScope: ToolRunScope;
  /** [Phase 3] 실행한 사용자 */
  user: AuthUser;
  /** [Phase 4] 요약된 Tool 결과 원문 보관 (recall_tool_result로 조회) */
  archive: ToolResultArchive;
  /** [Phase 4] 요약 압축 연속 실패 횟수 (2번 실패하면 이번 실행에서는 더 시도하지 않음) */
  compressionFailures: number;
  /** [Phase 4] 대기열 우선순위 (평가 등 백그라운드 실행은 background) */
  priority: QueuePriority;
}

/** 실행 경로 (실행 기록에 남는 값) */
export type RunChannel = "web" | "ide" | "eval";

/** run() 옵션 */
export interface RunOptions {
  /**
   * 요청 경로. IDE 가상 Agent 모델은 "ide" (승인 필요 Tool 제외)
   * [Phase 4] "eval": 품질 평가 실행 – Tool 범위는 ide와 같고(승인 화면 없음), 실행 기록에서 구분된다.
   */
  channel?: RunChannel;
  /** [Phase 3] 실행한 사용자 (생략 시 시스템 관리자 – 테스트·내부 호출용) */
  user?: AuthUser;
  /** [Phase 4] 대기열 우선순위 (기본 interactive, 평가 실행은 background) */
  priority?: QueuePriority;
}

/** [Phase 3] 선택 의존성 (테스트에서는 생략 가능) */
export interface AgentHooks {
  /** 일일 토큰 한도 확인 (넘으면 오류를 던짐) */
  assertWithinQuota?: (user: AuthUser) => void;
  /** 사용자 개인 기본 실행 제한 */
  userDefaults?: (userId: string) => RunLimitsOverride | null;
}

export class AgentService {
  constructor(
    private readonly configService: ConfigService,
    private readonly runtime: RuntimeReadiness,
    private readonly toolService: ToolService,
    private readonly provider: LlmProvider,
    private readonly queue: InferenceQueue,
    private readonly runRepository: RunRepository,
    private readonly approvalService: ApprovalService,
    private readonly hooks: AgentHooks = {},
  ) {}

  /** [Phase 3] 사용자별 진행 중 실행 수 */
  private readonly activeRuns = new Map<string, number>();

  /** 사용자의 진행 중 실행 수 */
  activeRunCount(userId: string): number {
    return this.activeRuns.get(userId) ?? 0;
  }

  /**
   * Agent 실행. 이벤트 스트림을 즉시 돌려주고, 실제 작업은 백그라운드에서 진행한다.
   * @param request    검증된 요청 DTO
   * @param userSignal 사용자 중지 신호 (SSE 연결이 끊기면 중단)
   */
  run(request: RunRequest, userSignal: AbortSignal, options: RunOptions = {}): AsyncIterable<AgentEvent> {
    const events = new AsyncEventChannel<AgentEvent>();
    const user = options.user ?? SYSTEM_ADMIN;
    const priority = options.priority ?? "interactive";
    void this.execute(request, userSignal, events, options.channel ?? "web", user, priority).finally(() => events.close());
    return events;
  }

  // ---------------------------------------------------------------------------
  // 실행 본체
  // ---------------------------------------------------------------------------

  private async execute(
    request: RunRequest,
    userSignal: AbortSignal,
    events: AsyncEventChannel<AgentEvent>,
    channel: RunChannel,
    user: AuthUser,
    priority: QueuePriority,
  ): Promise<void> {
    const runId = randomUUID();
    const startedAt = new Date();
    const limits = this.configService.resolveLimits(request.limits, this.hooks.userDefaults?.(user.id) ?? null);
    const config = this.configService.get();

    // 시작 전 검사: 동시 실행 수(다중 사용자 모드) → 일일 한도 → 모델 준비
    // 동시 실행 수는 검사 직후(첫 await 전에) 동기적으로 자리를 예약한다.
    // 검사와 증가 사이에 await가 끼면 같은 사용자의 동시 요청이 모두 검사를 통과하고,
    // 오래된 값으로 덮어써 집계가 틀어진다. (TOCTOU)
    if (config.mode === "multi" && this.activeRunCount(user.id) >= config.users.maxConcurrentRunsPerUser) {
      this.pushStartFailure(events, limits, new AppError("CONFLICT", "이미 실행 중인 요청이 있습니다. 끝나거나 중지한 뒤 다시 시도하세요."));
      return;
    }
    this.activeRuns.set(user.id, this.activeRunCount(user.id) + 1);
    try {
      let model: ModelInfo;
      try {
        this.hooks.assertWithinQuota?.(user);
        // 선택한 작업 폴더가 있는지 먼저 확인한다. (없으면 Tool마다 실패하지 않도록 시작 전에 중단)
        this.toolService.resolveWorkspace(user, request.workDir);
        model = await this.runtime.ensureReady();
      } catch (error) {
        this.pushStartFailure(events, limits, error);
        return;
      }
      await this.executeRun(request, userSignal, events, channel, user, { runId, startedAt, limits, model, priority });
    } finally {
      // 시작 전 실패를 포함한 모든 경로에서 예약한 자리를 돌려준다.
      const count = this.activeRunCount(user.id) - 1;
      if (count > 0) this.activeRuns.set(user.id, count);
      else this.activeRuns.delete(user.id);
    }
  }

  /** 시작 전 검사 실패를 run_finished(error) 이벤트로 알린다. */
  private pushStartFailure(events: AsyncEventChannel<AgentEvent>, limits: EffectiveLimits, error: unknown): void {
    const guard = new RunGuard(limits);
    events.push({
      type: "run_finished",
      stopReason: "error",
      finalAnswer: "",
      summarized: false,
      stats: guard.stats(),
      errorMessage: errorMessage(error),
      citations: [],
    });
    guard.dispose();
  }

  /** 실행 본체 (시작 검사 통과 후) */
  private async executeRun(
    request: RunRequest,
    userSignal: AbortSignal,
    events: AsyncEventChannel<AgentEvent>,
    channel: RunChannel,
    user: AuthUser,
    start: { runId: string; startedAt: Date; limits: EffectiveLimits; model: ModelInfo; priority: QueuePriority },
  ): Promise<void> {
    const { runId, startedAt, limits, model, priority } = start;
    const guard = new RunGuard(limits);
    // 평가 실행은 IDE와 같은 Tool 범위(승인 필요 Tool 제외)
    const toolChannel: ToolChannel = channel === "web" ? "web" : "ide";
    const tools = this.toolService.getToolsForMode(request.mode, toolChannel);
    const question = request.messages.at(-1)!;
    const runSignal = AbortSignal.any([userSignal, guard.wallSignal]);
    const citations = new CitationRegistry();
    const collectionIds = request.collectionIds && request.collectionIds.length > 0 ? request.collectionIds : null;
    const state: RunState = {
      runId,
      startedAt,
      mode: request.mode,
      model,
      limits,
      guard,
      userSignal,
      runSignal,
      events,
      system: { role: "system", content: buildSystemPrompt(request.mode, new Date(), normalizeWorkDir(request.workDir)) },
      history: request.messages.slice(0, -1).map((m) => ({ role: m.role, content: m.content })),
      work: [{ role: "user", content: question.content }],
      tools,
      toolDefinitions: this.toolService.toDefinitions(tools),
      audit: [],
      lastText: "",
      channel: toolChannel,
      sessionId: request.sessionId ?? null,
      citations,
      user,
      toolScope: { signal: runSignal, channel: toolChannel, user, collectionIds, citations, workDir: normalizeWorkDir(request.workDir) || null },
      archive: new ToolResultArchive(),
      compressionFailures: 0,
      priority,
    };
    // 웹 UI에서만 승인 요청을 할 수 있다. (IDE는 승인 화면이 없어 승인 필요 Tool이 제외됨)
    if (channel === "web") {
      state.toolScope.requestApproval = (spec, toolName) => this.requestApproval(state, spec, toolName);
    }

    events.push({ type: "run_started", runId, modelId: model.id, modelName: model.displayName, mode: request.mode, limits });
    guard.resumeClock();

    let stopReason: StopReason = "error";
    let finalAnswer = "";
    let summarized = false;
    let failure: string | undefined;

    try {
      const outcome = await this.loop(state);
      stopReason = outcome.stopReason;
      finalAnswer = outcome.finalAnswer;
    } catch (error) {
      ({ stopReason, failure } = this.classifyError(error, state));
      finalAnswer = state.lastText;
    }

    // 상한 도달 → 요약 1회 (gracefulStop)
    if (SUMMARIZABLE.has(stopReason) && this.configService.get().agent.gracefulStop && !userSignal.aborted) {
      try {
        finalAnswer = await this.summarize(state, stopReason);
        summarized = true;
      } catch (error) {
        if (userSignal.aborted) {
          // 요약 도중 사용자가 중지한 경우: 종료 사유를 "사용자 중지"로 바로잡는다.
          stopReason = "cancelled";
        } else {
          events.push({ type: "warning", message: `결과 요약에 실패했습니다: ${errorMessage(error)}` });
        }
      }
    }

    guard.dispose();
    const stats = guard.stats();
    const usedCitations = this.verifyCitations(state, finalAnswer);
    events.push({
      type: "run_finished",
      stopReason,
      finalAnswer,
      summarized,
      stats,
      ...(failure ? { errorMessage: failure } : {}),
      citations: usedCitations,
    });

    // 실행 기록 저장 실패는 사용자 응답에 영향을 주지 않도록 로그만 남긴다.
    await this.runRepository
      .save({
        runId,
        userId: user.id,
        channel,
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        modelId: model.id,
        mode: request.mode,
        limits,
        stats,
        stopReason,
        summarized,
        ...(failure ? { errorMessage: failure } : {}),
        questionPreview: question.content.slice(0, 200),
        tools: state.audit,
      })
      .catch((error: unknown) => console.error("[agent] 실행 기록 저장 실패:", error));
  }

  /**
   * [Phase 2] 답변의 인용 [n] 검증 (설계서 §7.3)
   * - 검색 결과에 없던 번호는 경고로 알린다(모델이 지어낸 출처).
   * - 문서를 검색했는데 답변에 출처가 하나도 없으면 경고한다.
   * @returns 답변에 실제로 쓰인 인용 목록 (화면 출처 표시용)
   */
  private verifyCitations(state: RunState, answer: string): Citation[] {
    if (state.citations.size === 0 || !answer) return [];
    const { used, invalid } = state.citations.verify(answer);
    if (this.configService.get().rag.verifyCitations) {
      if (invalid.length > 0) {
        state.events.push({
          type: "warning",
          message: `답변의 출처 번호 ${invalid.map((n) => `[${n}]`).join(", ")}는 검색 결과에 없습니다. 해당 내용은 원문을 직접 확인하세요.`,
        });
      }
      if (used.length === 0 && state.mode === "docs") {
        state.events.push({ type: "warning", message: "답변에 문서 출처 표기가 없습니다. 내용을 원문과 대조해 확인하세요." });
      }
    }
    return used;
  }

  /**
   * [Phase 2] 승인 요청 (설계서 §5.1-d)
   * - 같은 세션에서 이미 "세션 동안 허용"한 작업이면 묻지 않고 허용한다.
   * - 승인을 기다리는 동안 실행 시간 시계를 멈춘다(사용자가 읽는 시간으로 시간 초과되지 않게).
   * - 실행이 중지되면 거부로 처리한다.
   */
  private async requestApproval(state: RunState, spec: ApprovalSpec, toolName: string): Promise<ApprovalDecision> {
    if (this.approvalService.hasGrant(state.sessionId, spec.grantKey)) {
      state.events.push({ type: "warning", message: `이 세션에서 허용한 작업이라 승인 없이 실행합니다: ${spec.title}` });
      return "approve";
    }
    const { approval } = this.configService.get();
    state.guard.pauseClock();
    // 화면이 approval_required에서 받은 ID와 결과 이벤트를 맞추기 위해 보관
    let approvalId = "";
    try {
      const decision = await this.approvalService.request(
        {
          toolName,
          title: spec.title,
          kind: spec.kind,
          detail: spec.detail,
          reason: spec.reason,
          ruleId: spec.ruleId,
          // 세션 ID가 없으면 세션 허용을 기억할 수 없으므로 선택지를 숨긴다.
          allowSessionScope: spec.allowSessionScope && state.sessionId !== null,
        },
        {
          sessionId: state.sessionId,
          grantKey: spec.grantKey,
          userId: state.user.id,
          timeoutSec: approval.timeoutSec,
          signal: state.userSignal,
          onRequest: (view) => {
            approvalId = view.approvalId;
            state.events.push({ type: "approval_required", request: view });
          },
        },
      );
      state.events.push({ type: "approval_resolved", approvalId, decision });
      state.audit.push({
        callId: `approval:${toolName}`,
        name: `${toolName}(승인)`,
        arguments: { title: spec.title, ruleId: spec.ruleId },
        ok: decision === "approve" || decision === "approve_session",
        durationMs: 0,
        outputPreview: `승인 결과: ${decision}`,
      });
      return decision;
    } finally {
      state.guard.resumeClock();
    }
  }

  /** 예외를 종료 사유로 분류 */
  private classifyError(error: unknown, state: RunState): { stopReason: StopReason; failure?: string } {
    if (state.userSignal.aborted) return { stopReason: "cancelled" };
    if (state.guard.wallSignal.aborted || state.guard.wallSignal.reason === WALL_TIMEOUT_REASON) {
      return { stopReason: "timeout" };
    }
    if (isAppError(error) && error.code === "QUEUE_TIMEOUT") {
      return { stopReason: "queue_timeout", failure: error.message };
    }
    return { stopReason: "error", failure: errorMessage(error) };
  }

  /** 반복 루프. 정상 종료 또는 상한 도달 시 결과를 돌려준다. (중단·오류는 예외) */
  private async loop(state: RunState): Promise<{ stopReason: StopReason; finalAnswer: string }> {
    const { guard, limits, events } = state;
    const jsonMode = state.model.toolCallMode === "json_schema";
    const loopDetector = new LoopDetector(this.configService.get().agent.loopDetectThreshold);
    const maxInvalidRetries = this.configService.get().agent.maxInvalidToolCallRetries;
    let invalidStreak = 0;

    while (true) {
      const stop = guard.checkBeforeIteration();
      if (stop) return { stopReason: stop, finalAnswer: state.lastText };

      guard.iterations += 1;
      events.push({ type: "iteration_started", iteration: guard.iterations });

      // ---- LLM 호출 ----------------------------------------------------------
      // JSON 모드는 응답 원문이 JSON이라 그대로 보여 주지 않고, 해석한 뒤 최종 답변만 보낸다.
      // (Tool이 하나도 없으면 JSON 형식을 강제하지 않으므로 그대로 스트리밍)
      const useTools = state.tools.length > 0;
      const result = await this.callModel(state, { useTools, streamToUser: !(jsonMode && useTools) });

      // ---- 응답 해석 ----------------------------------------------------------
      let text = result.content;
      let toolCalls: ToolCall[] = result.toolCalls;

      if (jsonMode && state.tools.length > 0) {
        const parsed = parseJsonModeResponse(result.content);
        if (parsed.kind === "invalid") {
          invalidStreak += 1;
          if (invalidStreak > maxInvalidRetries) return { stopReason: "invalid_tool_calls", finalAnswer: state.lastText };
          events.push({ type: "warning", message: `모델 응답 형식 오류로 다시 요청합니다: ${parsed.error}` });
          state.work.push({ role: "assistant", content: result.content });
          state.work.push({ role: "user", content: buildFormatRetryPrompt(parsed.error) });
          continue;
        }
        if (parsed.kind === "final") {
          text = parsed.content;
          toolCalls = [];
          // JSON 모드는 원문 스트리밍을 화면에 보여 주지 않았으므로 최종 답변을 한 번에 보낸다.
          events.push({ type: "assistant_delta", text });
        } else {
          text = "";
          toolCalls = [toToolCall(parsed, `call_${randomUUID().slice(0, 8)}`)];
        }
      }

      if (text) state.lastText = text;

      // 최종 답변
      if (toolCalls.length === 0) {
        return { stopReason: "completed", finalAnswer: text };
      }

      // ---- Tool 실행 ----------------------------------------------------------
      state.work.push({ role: "assistant", content: text || null, tool_calls: toolCalls });
      let pendingStop: StopReason | null = null;

      for (const [index, call] of toolCalls.entries()) {
        const name = call.function.name;
        const rawArgs = call.function.arguments;
        const skip = (message: string) => {
          state.work.push({ role: "tool", tool_call_id: call.id, name, content: `실행하지 않음: ${message}` });
        };

        // (1) 이전 호출에서 종료가 결정됐으면 나머지는 실행하지 않는다.
        //     (tool_calls마다 tool 응답이 있어야 다음 호출의 대화 형식이 깨지지 않음)
        if (pendingStop) {
          skip("실행이 종료되어 건너뜀");
          continue;
        }
        // (2) 응답 1회당 호출 수 상한
        if (index >= limits.maxToolCallsPerIteration) {
          skip(`한 번에 최대 ${limits.maxToolCallsPerIteration}개까지만 실행합니다. 필요하면 다음 응답에서 다시 호출하세요.`);
          events.push({ type: "warning", message: `한 번에 요청한 Tool 호출이 많아 ${name} 호출을 건너뛰었습니다.` });
          continue;
        }
        // (3) 실행 전체 호출 수 상한
        if (!guard.canRunTool()) {
          pendingStop = "max_tool_calls";
          skip("Tool 호출 수 상한에 도달함");
          continue;
        }
        // (4) 반복 감지
        const verdict = loopDetector.record(name, rawArgs);
        if (verdict === "stop") {
          pendingStop = "loop_detected";
          skip("같은 호출 반복으로 실행 종료");
          continue;
        }
        if (verdict === "warn") {
          events.push({ type: "warning", message: `같은 호출(${name})이 반복되어 실행하지 않고 경고했습니다.` });
          state.work.push({ role: "tool", tool_call_id: call.id, name, content: LOOP_WARNING_MESSAGE });
          continue;
        }

        // (5) 실행
        events.push({ type: "tool_call", callId: call.id, name, arguments: safeParseJson(rawArgs) ?? rawArgs });
        const execution = await this.toolService.execute(state.tools, name, rawArgs, state.toolScope);
        guard.recordToolCall();

        // 사용자 중지·시간 초과로 Tool이 중단됐으면 루프 전체를 끝낸다.
        if (state.runSignal.aborted) throw state.runSignal.reason;

        invalidStreak = !execution.ok && INVALID_CALL_CODES.has(execution.code) ? invalidStreak + 1 : 0;
        events.push({
          type: "tool_result",
          callId: call.id,
          name,
          ok: execution.ok,
          output: execution.output,
          durationMs: execution.durationMs,
        });
        state.work.push({ role: "tool", tool_call_id: call.id, name, content: execution.output });
        state.audit.push({
          callId: call.id,
          name,
          arguments: safeParseJson(rawArgs) ?? rawArgs,
          ok: execution.ok,
          durationMs: execution.durationMs,
          outputPreview: execution.output.slice(0, 500),
        });
        events.push({ type: "stats", stats: guard.stats() });
      }

      if (invalidStreak > maxInvalidRetries) return { stopReason: "invalid_tool_calls", finalAnswer: state.lastText };
      if (pendingStop) return { stopReason: pendingStop, finalAnswer: state.lastText };
    }
  }

  /**
   * LLM 1회 호출: 컨텍스트 맞추기 → 대기열 → 호출 → 사용량 기록
   * @param useTools     Tool을 제공할지 (gracefulStop 요약에서는 false)
   * @param streamToUser 생성 중인 텍스트를 화면에 실시간 전송할지
   * @param signal       중단 신호 (기본: 실행 신호)
   * @param maxTokens    생성 토큰 상한 (기본: RunGuard 계산값)
   */
  private async callModel(
    state: RunState,
    options: {
      useTools: boolean;
      streamToUser: boolean;
      signal?: AbortSignal;
      maxTokens?: number;
      extraUserMessage?: string;
      /** LLM 요약 압축을 건너뛴다 (gracefulStop 요약: 제한 시간 안에 LLM 호출 1회로 끝내기 위해) */
      skipCompression?: boolean;
    },
  ): Promise<ChatResult> {
    const { guard, events } = state;
    const config = this.configService.get();
    const jsonMode = state.model.toolCallMode === "json_schema";
    const contextSize = Math.min(config.llm.contextSize, state.model.maxContext);
    const signal = options.signal ?? state.runSignal;

    // 0) [Phase 4] 프롬프트가 기준을 넘으면 오래된 대화·Tool 결과를 LLM으로 요약한다.
    if (config.context.compression && state.compressionFailures < 2 && !options.skipCompression) {
      const estimated = estimatePromptTokens([state.system, ...state.history, ...state.work], state.toolDefinitions);
      if (estimated > contextSize * config.context.triggerRatio) {
        // 이번 호출의 신호를 그대로 쓴다. 실행 신호(runSignal)는 시간 초과 후 이미 중단돼 있을 수 있다.
        await this.compressContext(state, contextSize, signal);
      }
    }
    const toolDefinitions = options.useTools ? state.toolDefinitions : [];

    // 1) 컨텍스트 예산 안으로 맞추기 (요약 후에도 넘치면 생략·제거)
    const work = options.extraUserMessage
      ? [...state.work, { role: "user" as const, content: options.extraUserMessage }]
      : state.work;
    const budget = Math.floor(contextSize * config.llm.contextSafetyRatio);
    const fitted = fitToContext(state.system, state.history, work, toolDefinitions, budget);
    if (fitted.trimmed) {
      events.push({ type: "warning", message: "대화가 길어 오래된 도구 결과·대화 일부를 생략하고 진행합니다." });
    }

    // 2) 모델 형식에 맞게 메시지 변환
    //    JSON 모드 모델은 Tool을 주지 않는 호출(요약 등)에서도 이전 Tool 메시지를 변환해야
    //    대화 템플릿 오류(지원하지 않는 tool 역할)가 나지 않는다.
    const hasToolMessages = fitted.messages.some((m) => m.role === "tool" || (m.role === "assistant" && m.tool_calls?.length));
    const messages =
      jsonMode && (toolDefinitions.length > 0 || hasToolMessages)
        ? toJsonModeMessages(fitted.messages, toolDefinitions)
        : fitted.messages;
    const maxTokens = Math.min(
      options.maxTokens ?? guard.responseTokenBudget(fitted.estimatedTokens),
      // 컨텍스트에 남은 공간보다 많이 생성할 수는 없다.
      Math.max(64, contextSize - fitted.estimatedTokens),
    );

    return this.invokeModel(state, {
      messages,
      ...(jsonMode
        ? toolDefinitions.length > 0
          ? { jsonSchema: buildJsonModeSchema(toolDefinitions) }
          : {}
        : toolDefinitions.length > 0
          ? { tools: toolDefinitions }
          : {}),
      maxTokens,
      signal,
      onDelta: options.streamToUser ? (text) => events.push({ type: "assistant_delta", text }) : undefined,
    });
  }

  /**
   * 대기열 → LLM 호출 → 사용량 기록 (callModel·요약 압축 공용)
   * 대기 시간은 실행 시간에서 제외한다.
   */
  private async invokeModel(
    state: RunState,
    request: {
      messages: ChatMessage[];
      tools?: ToolDefinition[];
      jsonSchema?: JsonSchema;
      maxTokens: number;
      signal: AbortSignal;
      onDelta?: (text: string) => void;
    },
  ): Promise<ChatResult> {
    const { guard, events } = state;
    const config = this.configService.get();
    const signal = request.signal;

    // 3) 추론 대기열 (대기 시간은 실행 시간에서 제외)
    guard.pauseClock();
    let ticket;
    try {
      ticket = await this.queue.acquire(
        signal,
        config.queue.maxWaitSec * 1_000,
        (position) => {
          if (position > 0) events.push({ type: "queued", position });
        },
        // [Phase 3] 사용자별 라운드로빈 공정성, [Phase 4] 평가 실행은 background
        { userId: state.user.id, priority: state.priority },
      );
    } finally {
      guard.resumeClock();
    }
    guard.addQueueWait(ticket.waitedMs);

    // 4) LLM 호출 (호출 1회 타임아웃 + 실행 중단 신호)
    try {
      const result = await this.provider.chat(
        {
          messages: request.messages,
          ...(request.tools ? { tools: request.tools } : {}),
          ...(request.jsonSchema ? { jsonSchema: request.jsonSchema } : {}),
          maxTokens: request.maxTokens,
          temperature: state.limits.temperature,
          slotId: ticket.slotId,
          signal: AbortSignal.any([signal, AbortSignal.timeout(config.llm.requestTimeoutSec * 1_000)]),
        },
        request.onDelta,
      );
      guard.recordUsage(result.usage, result.tokensPerSec);
      events.push({ type: "stats", stats: guard.stats() });
      return result;
    } finally {
      ticket.release();
    }
  }

  /**
   * [Phase 4] 컨텍스트 요약 압축 (설계서 §5.3)
   * 실패해도 예외를 던지지 않는다(사용자 중지·시간 초과 제외). 다음 단계의 생략·제거 방식이 대신 동작한다.
   */
  private async compressContext(state: RunState, contextSize: number, signal: AbortSignal): Promise<void> {
    const options = this.configService.get().context;
    const plan = planCompression(state.history, state.work, options, state.archive);
    if (!plan) return;

    const question = state.work.find((m) => m.role === "user")?.content ?? "";
    // 요약 입력 예산 = 컨텍스트 − 요약 응답 몫 − 여유
    const inputBudget = contextSize - options.summaryMaxTokens - 64;
    const messages = buildCompressionMessages(plan, state.work, question, options.maxCharsPerResult, inputBudget);
    // 요약 입력 자체가 컨텍스트를 넘으면 시도하지 않는다.
    if (estimatePromptTokens(messages) + options.summaryMaxTokens > contextSize) {
      state.compressionFailures = 2;
      return;
    }

    try {
      const result = await this.invokeModel(state, {
        messages,
        jsonSchema: compressionSchema(plan.toolTargets.map((t) => t.ref)),
        maxTokens: options.summaryMaxTokens,
        signal,
      });
      const parsed = parseCompression(result.content);
      if (!parsed) throw new Error("요약 응답 형식이 올바르지 않습니다.");

      const canRecall = state.tools.length > 0;
      const applied = applyCompression(state.history, state.work, plan, parsed, state.archive, canRecall);
      if (applied.compressedResults === 0 && !applied.compressedHistory) throw new Error("요약할 내용이 없었습니다.");
      state.history = applied.history;
      state.work = applied.work;
      state.compressionFailures = 0;

      // 원문 조회 Tool을 이번 실행에 추가 (처음 압축할 때 1회)
      if (canRecall && applied.compressedResults > 0 && !state.tools.some((t) => t.name === RECALL_TOOL_NAME)) {
        state.tools = [...state.tools, createRecallTool(state.archive)];
        state.toolDefinitions = this.toolService.toDefinitions(state.tools);
      }
      const parts = [
        applied.compressedHistory ? "이전 대화" : null,
        applied.compressedResults > 0 ? `도구 결과 ${applied.compressedResults}건` : null,
      ].filter(Boolean);
      state.events.push({ type: "warning", message: `대화가 길어 요약해 이어서 진행합니다 (요약: ${parts.join(", ")}).` });
    } catch (error) {
      if (signal.aborted) throw error;
      state.compressionFailures += 1;
      console.warn("[agent] 컨텍스트 요약 실패:", errorMessage(error));
    }
  }

  /** 상한 도달 시 Tool 없이 지금까지의 결과를 요약 (gracefulStop) */
  private async summarize(state: RunState, reason: StopReason): Promise<string> {
    const { events } = state;
    // 요약 관련 값(추가 시간·최대 토큰)은 요청별로 바꿀 수 없는 설정값을 그대로 쓴다.
    const agentConfig = this.configService.get().agent;
    events.push({ type: "warning", message: `${STOP_REASON_LABELS[reason]} → 지금까지의 결과를 정리합니다.` });

    // 실행 시간 초과 후에도 요약할 수 있도록, 사용자 중지 + 요약 전용 제한 시간만 적용한다.
    // LLM 압축은 건너뛰고(요약 제한 시간 안에 호출 1회) 넘치는 부분은 fitToContext의 생략·제거로 맞춘다.
    const signal = AbortSignal.any([state.userSignal, AbortSignal.timeout(agentConfig.gracefulStopTimeoutSec * 1_000)]);
    const jsonMode = state.model.toolCallMode === "json_schema";

    // 화면에서 이전 반복의 부분 텍스트와 구분되도록 구분선을 먼저 보낸다.
    events.push({ type: "assistant_delta", text: "\n\n---\n\n" });
    const result = await this.callModel(state, {
      useTools: false,
      streamToUser: !jsonMode,
      signal,
      maxTokens: agentConfig.gracefulStopMaxTokens,
      extraUserMessage: buildGracefulStopPrompt(STOP_REASON_LABELS[reason]),
      skipCompression: true,
    });

    let text = result.content;
    if (jsonMode) {
      // JSON 모드 모델은 이전 대화 패턴대로 {"type":"final",...}로 답할 수 있다.
      const parsed = parseJsonModeResponse(result.content);
      if (parsed.kind === "final") text = parsed.content;
      events.push({ type: "assistant_delta", text });
    }
    if (!text.trim()) throw new AppError("UPSTREAM_ERROR", "요약 응답이 비어 있습니다.");
    return text;
  }
}
