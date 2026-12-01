/**
 * RunGuard – 실행 상한 감시 (설계서 §4.3 / §9.2 Guardrail)
 * =============================================================================
 * Agent 실행 1건 동안 반복 횟수, 토큰, Tool 호출 수, 실행 시간을 집계하고
 * 상한에 도달했는지 판단한다.
 *
 * 실행 시간(maxWallTimeSec) 처리
 *   - "대기열에서 기다린 시간"은 실행 시간에서 뺀다. (다른 사용자의 요청 때문에 기다린 시간으로
 *     내 실행이 시간 초과되면 안 되므로)
 *   - 그래서 단순 시작 시각 비교 대신 "멈출 수 있는 시계"(pause/resume)를 쓴다.
 *   - 시계가 남은 시간을 다 쓰면 wallSignal이 중단(abort)되어, 진행 중인 LLM 생성·Tool 실행이
 *     즉시 멈춘다.
 */
import type { EffectiveLimits, RunStats, StopReason } from "@/shared/types/agent-events";
import type { TokenUsage } from "../llm/types";

/** 실행 시간 초과로 중단될 때 signal.reason에 담기는 값 */
export const WALL_TIMEOUT_REASON = "wall_timeout";

export class RunGuard {
  iterations = 0;
  toolCalls = 0;
  promptTokens = 0;
  completionTokens = 0;
  queueWaitMs = 0;
  lastTokensPerSec: number | null = null;

  /** 실행 시간 초과 시 중단되는 컨트롤러 */
  private readonly wallController = new AbortController();
  /** 지금까지 실제로 흐른 실행 시간(일시정지 구간 제외, ms) */
  private consumedMs = 0;
  /** 시계가 돌고 있으면 마지막으로 다시 시작한 시각, 멈춰 있으면 null */
  private runningSince: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly limits: EffectiveLimits,
    private readonly now: () => number = Date.now,
  ) {}

  /** 실행 시간 초과 신호 */
  get wallSignal(): AbortSignal {
    return this.wallController.signal;
  }

  /** 대기열 제외 경과 시간(ms) */
  get elapsedMs(): number {
    return this.consumedMs + (this.runningSince !== null ? this.now() - this.runningSince : 0);
  }

  get totalTokens(): number {
    return this.promptTokens + this.completionTokens;
  }

  // ---- 실행 시계 -------------------------------------------------------------

  /** 시계 시작/재개 */
  resumeClock(): void {
    if (this.runningSince !== null || this.wallController.signal.aborted) return;
    this.runningSince = this.now();
    const remaining = this.limits.maxWallTimeSec * 1_000 - this.consumedMs;
    if (remaining <= 0) {
      this.wallController.abort(WALL_TIMEOUT_REASON);
      return;
    }
    this.timer = setTimeout(() => this.wallController.abort(WALL_TIMEOUT_REASON), remaining);
  }

  /** 시계 일시정지 (대기열 대기 동안) */
  pauseClock(): void {
    if (this.runningSince === null) return;
    this.consumedMs += this.now() - this.runningSince;
    this.runningSince = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** 실행 종료 시 타이머 정리 */
  dispose(): void {
    this.pauseClock();
  }

  // ---- 상한 판단 -------------------------------------------------------------

  /** 다음 반복을 시작해도 되는지. 상한에 걸렸으면 종료 사유를 돌려준다. */
  checkBeforeIteration(): StopReason | null {
    if (this.wallController.signal.aborted || this.elapsedMs >= this.limits.maxWallTimeSec * 1_000) return "timeout";
    if (this.iterations >= this.limits.maxIterations) return "max_iterations";
    if (this.totalTokens >= this.limits.maxTotalTokens) return "max_total_tokens";
    if (this.completionTokens >= this.limits.maxGeneratedTokens) return "max_generated_tokens";
    return null;
  }

  /** Tool을 더 실행할 수 있는지 */
  canRunTool(): boolean {
    return this.toolCalls < this.limits.maxTotalToolCalls;
  }

  /**
   * 이번 LLM 호출에 허용할 최대 생성 토큰.
   * 응답당 상한, 남은 생성 토큰, 남은 누적 토큰(예상 프롬프트 포함) 중 가장 작은 값.
   * 최소 64토큰은 보장해 응답이 아예 만들어지지 않는 일을 막는다.
   */
  responseTokenBudget(estimatedPromptTokens: number): number {
    const remainingGenerated = this.limits.maxGeneratedTokens - this.completionTokens;
    const remainingTotal = this.limits.maxTotalTokens - this.totalTokens - estimatedPromptTokens;
    return Math.max(64, Math.min(this.limits.maxTokensPerResponse, remainingGenerated, remainingTotal));
  }

  // ---- 기록 ------------------------------------------------------------------

  recordUsage(usage: TokenUsage, tokensPerSec: number | null): void {
    this.promptTokens += usage.promptTokens;
    this.completionTokens += usage.completionTokens;
    if (tokensPerSec !== null) this.lastTokensPerSec = tokensPerSec;
  }

  recordToolCall(): void {
    this.toolCalls += 1;
  }

  addQueueWait(ms: number): void {
    this.queueWaitMs += ms;
  }

  /** 현재 통계 */
  stats(): RunStats {
    return {
      iterations: this.iterations,
      toolCalls: this.toolCalls,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      totalTokens: this.totalTokens,
      elapsedMs: this.elapsedMs,
      queueWaitMs: this.queueWaitMs,
      lastTokensPerSec: this.lastTokensPerSec,
    };
  }
}
