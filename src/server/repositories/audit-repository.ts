/**
 * AuditRepository – 실행 기록·감사 로그·게이트웨이 사용량 (SQLite) – [Phase 3]
 * =============================================================================
 * 설계서 §13
 *   runs          : Agent 실행 1건 요약 (사용자·채널·모델·토큰·시간·종료 사유)
 *   audit_logs    : Tool 호출·승인·관리 작업·로그인 (쉘 명령·diff 등 상세 보존)
 *   gateway_usage : IDE 게이트웨이 요청 (API 키·IP·토큰·지연시간)
 *
 * Phase 1~2의 JSONL 파일(RunRepository)을 DB로 옮겼다. 실행 1건과 그 Tool 감사 기록은
 * 한 트랜잭션으로 저장해 일부만 남는 일이 없게 한다.
 */
import type { AuditKind, AuditRecord, LogPurgeInput, LogPurgeResult, RunSummary } from "@/shared/schemas/admin";
import type { AppDatabase } from "../db/database";
import type { RunRecord, RunRepository } from "./run-repository";

/** 감사 기록 추가 입력 */
export interface NewAuditRecord {
  userId: string | null;
  kind: AuditKind;
  action: string;
  target?: string | null;
  ok: boolean;
  detail?: unknown;
  runId?: string | null;
  ip?: string | null;
}

/** 게이트웨이 사용량 1건 */
export interface GatewayUsageRecord {
  userId: string | null;
  apiKeyId: string | null;
  ip: string | null;
  endpoint: string;
  requestedModel: string | null;
  actualModel: string | null;
  promptTokens: number;
  completionTokens: number;
  durationMs: number;
  status: number;
}

/** [Phase 4] 일별 사용 추이 (대시보드) */
export interface DailyUsage {
  /** 현지 날짜 YYYY-MM-DD */
  date: string;
  webRuns: number;
  webTokens: number;
  /** IDE 게이트웨이 요청 + 가상 Agent 실행 */
  ideRequests: number;
  ideTokens: number;
  /** 품질 평가 실행 문항 수 */
  evalRuns: number;
}

/** 사용자별 사용량 (대시보드) */
export interface UsageByUser {
  userId: string | null;
  username: string | null;
  runs: number;
  runTokens: number;
  gatewayRequests: number;
  gatewayTokens: number;
}

export class AuditRepository implements RunRepository {
  constructor(private readonly database: AppDatabase) {}

  private get db() {
    return this.database.db;
  }

  // ---------------------------------------------------------------------------
  // 실행 기록 (RunRepository 구현)
  // ---------------------------------------------------------------------------

  async save(record: RunRecord): Promise<void> {
    this.database.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO runs (id, user_id, channel, mode, model_id, started_at, finished_at, stop_reason, summarized,
             iterations, tool_calls, prompt_tokens, completion_tokens, total_tokens, elapsed_ms, queue_wait_ms,
             tokens_per_sec, error_message, question_preview, limits)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.runId,
          record.userId ?? null,
          record.channel,
          record.mode,
          record.modelId,
          record.startedAt,
          record.finishedAt,
          record.stopReason,
          record.summarized ? 1 : 0,
          record.stats.iterations,
          record.stats.toolCalls,
          record.stats.promptTokens,
          record.stats.completionTokens,
          record.stats.totalTokens,
          Math.round(record.stats.elapsedMs),
          Math.round(record.stats.queueWaitMs),
          record.stats.lastTokensPerSec,
          record.errorMessage ?? null,
          record.questionPreview,
          JSON.stringify(record.limits),
        );
      for (const tool of record.tools) {
        this.add({
          userId: record.userId ?? null,
          kind: tool.name.endsWith("(승인)") ? "approval" : "tool",
          action: tool.name,
          target: null,
          ok: tool.ok,
          detail: { callId: tool.callId, arguments: tool.arguments, durationMs: tool.durationMs, output: tool.outputPreview },
          runId: record.runId,
        });
      }
    });
  }

  listRuns(options: { userId?: string; limit: number; before?: string }): RunSummary[] {
    const where: string[] = [];
    const values: (string | number)[] = [];
    if (options.userId) {
      where.push("r.user_id = ?");
      values.push(options.userId);
    }
    if (options.before) {
      where.push("r.started_at < ?");
      values.push(options.before);
    }
    const rows = this.db
      .prepare(
        `SELECT r.*, u.username FROM runs r LEFT JOIN users u ON u.id = r.user_id
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY r.started_at DESC LIMIT ?`,
      )
      .all(...values, options.limit) as unknown as Record<string, string | number | null>[];
    return rows.map((r) => ({
      id: String(r.id),
      userId: (r.user_id as string | null) ?? null,
      username: (r.username as string | null) ?? null,
      channel: String(r.channel),
      mode: String(r.mode),
      modelId: String(r.model_id),
      startedAt: String(r.started_at),
      stopReason: String(r.stop_reason),
      iterations: Number(r.iterations),
      toolCalls: Number(r.tool_calls),
      totalTokens: Number(r.total_tokens),
      elapsedMs: Number(r.elapsed_ms),
      tokensPerSec: r.tokens_per_sec === null ? null : Number(r.tokens_per_sec),
      questionPreview: String(r.question_preview),
    }));
  }

  // ---------------------------------------------------------------------------
  // 감사 로그
  // ---------------------------------------------------------------------------

  add(record: NewAuditRecord): void {
    this.db
      .prepare(
        "INSERT INTO audit_logs (at, user_id, kind, action, target, ok, detail, run_id, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        new Date().toISOString(),
        record.userId,
        record.kind,
        record.action,
        record.target ?? null,
        record.ok ? 1 : 0,
        record.detail === undefined ? null : JSON.stringify(record.detail),
        record.runId ?? null,
        record.ip ?? null,
      );
  }

  list(options: { kind?: AuditKind; userId?: string; before?: number; limit: number }): AuditRecord[] {
    const where: string[] = [];
    const values: (string | number)[] = [];
    if (options.kind) {
      where.push("a.kind = ?");
      values.push(options.kind);
    }
    if (options.userId) {
      where.push("a.user_id = ?");
      values.push(options.userId);
    }
    if (options.before) {
      where.push("a.id < ?");
      values.push(options.before);
    }
    const rows = this.db
      .prepare(
        `SELECT a.*, u.username FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY a.id DESC LIMIT ?`,
      )
      .all(...values, options.limit) as unknown as Record<string, string | number | null>[];
    return rows.map((r) => ({
      id: Number(r.id),
      at: String(r.at),
      userId: (r.user_id as string | null) ?? null,
      username: (r.username as string | null) ?? null,
      kind: r.kind as AuditKind,
      action: String(r.action),
      target: (r.target as string | null) ?? null,
      ok: Number(r.ok) === 1,
      detail: r.detail ? (JSON.parse(String(r.detail)) as unknown) : null,
      runId: (r.run_id as string | null) ?? null,
      ip: (r.ip as string | null) ?? null,
    }));
  }

  // ---------------------------------------------------------------------------
  // 기록 삭제 (관리자 전용 – DELETE /api/admin/logs)
  // ---------------------------------------------------------------------------

  /**
   * 감사 로그·실행 기록을 지우고, 지운 사실을 감사 로그에 한 건 남긴다(한 트랜잭션).
   *   - olderThanDays를 주면 그보다 오래된 기록만, 생략하면 전부 지운다(초기화).
   *   - 삭제 기록은 삭제 뒤에 추가하므로 전체 초기화 후에도 "누가 언제 무엇을 지웠는지"는 남는다.
   *   - 실행 기록(runs)은 사용자 일일 토큰 한도 계산에도 쓰이므로, 오늘 기록을 지우면 오늘 사용량도 0부터 다시 센다.
   *   - 게이트웨이 사용량(gateway_usage)은 한도·대시보드 통계용이라 지우지 않는다.
   */
  purge(
    input: LogPurgeInput,
    actor: { userId: string | null; ip?: string | null },
    now: Date = new Date(),
  ): LogPurgeResult {
    const cutoff = input.olderThanDays ? new Date(now.getTime() - input.olderThanDays * 24 * 60 * 60 * 1_000).toISOString() : null;
    return this.database.transaction(() => {
      const result: LogPurgeResult = { auditLogs: 0, runs: 0 };
      if (input.target === "audit" || input.target === "all") {
        const statement = cutoff
          ? this.db.prepare("DELETE FROM audit_logs WHERE at < ?").run(cutoff)
          : this.db.prepare("DELETE FROM audit_logs").run();
        result.auditLogs = Number(statement.changes);
      }
      if (input.target === "runs" || input.target === "all") {
        const statement = cutoff
          ? this.db.prepare("DELETE FROM runs WHERE started_at < ?").run(cutoff)
          : this.db.prepare("DELETE FROM runs").run();
        result.runs = Number(statement.changes);
      }
      this.add({
        userId: actor.userId,
        kind: "admin",
        action: "logs.purge",
        target: input.target,
        ok: true,
        detail: { olderThanDays: input.olderThanDays ?? null, cutoff, deleted: result },
        ip: actor.ip ?? null,
      });
      return result;
    });
  }

  // ---------------------------------------------------------------------------
  // 게이트웨이 사용량
  // ---------------------------------------------------------------------------

  addGatewayUsage(record: GatewayUsageRecord): void {
    this.db
      .prepare(
        `INSERT INTO gateway_usage (at, user_id, api_key_id, ip, endpoint, requested_model, actual_model,
           prompt_tokens, completion_tokens, duration_ms, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date().toISOString(),
        record.userId,
        record.apiKeyId,
        record.ip,
        record.endpoint,
        record.requestedModel,
        record.actualModel,
        record.promptTokens,
        record.completionTokens,
        record.durationMs,
        record.status,
      );
  }

  /** 기간 안의 사용자 토큰 합계 (웹 Agent 실행 + 게이트웨이) – 일일 한도 확인용 */
  tokensSince(userId: string, since: string): number {
    // [Phase 4] 관리자가 돌린 품질 평가(channel='eval')는 개인 사용량·한도에서 뺀다.
    const runs = this.db
      .prepare("SELECT coalesce(sum(total_tokens), 0) AS n FROM runs WHERE user_id = ? AND started_at >= ? AND channel != 'eval'")
      .get(userId, since) as {
      n: number;
    };
    const gateway = this.db
      .prepare("SELECT coalesce(sum(prompt_tokens + completion_tokens), 0) AS n FROM gateway_usage WHERE user_id = ? AND at >= ?")
      .get(userId, since) as { n: number };
    return Number(runs.n) + Number(gateway.n);
  }

  /** 사용자별 사용량 (대시보드) */
  usageByUser(since: string): UsageByUser[] {
    const rows = this.db
      .prepare(
        `SELECT u.id AS user_id, u.username,
           (SELECT count(*) FROM runs r WHERE r.user_id = u.id AND r.started_at >= ? AND r.channel != 'eval') AS runs,
           (SELECT coalesce(sum(total_tokens), 0) FROM runs r WHERE r.user_id = u.id AND r.started_at >= ? AND r.channel != 'eval') AS run_tokens,
           (SELECT count(*) FROM gateway_usage g WHERE g.user_id = u.id AND g.at >= ?) AS gateway_requests,
           (SELECT coalesce(sum(prompt_tokens + completion_tokens), 0) FROM gateway_usage g WHERE g.user_id = u.id AND g.at >= ?) AS gateway_tokens
         FROM users u ORDER BY u.username`,
      )
      .all(since, since, since, since) as unknown as Record<string, string | number | null>[];
    return rows.map((r) => ({
      userId: (r.user_id as string | null) ?? null,
      username: (r.username as string | null) ?? null,
      runs: Number(r.runs),
      runTokens: Number(r.run_tokens),
      gatewayRequests: Number(r.gateway_requests),
      gatewayTokens: Number(r.gateway_tokens),
    }));
  }

  /**
   * [Phase 4] 일별 사용 추이 (대시보드) – 웹·IDE·평가 경로별 실행 수와 토큰
   * 날짜는 서버 PC의 현지 날짜로 묶는다(UTC로 묶으면 한국 시간 오전 9시에 날짜가 바뀌어 보임).
   * 다중 사용자(최대 ~4명) 규모라 7일치 행을 읽어 메모리에서 묶어도 충분히 빠르다.
   */
  dailyTrend(since: string): DailyUsage[] {
    const localDate = (iso: string) => {
      const d = new Date(iso);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const days = new Map<string, DailyUsage>();
    const day = (iso: string): DailyUsage => {
      const key = localDate(iso);
      let entry = days.get(key);
      if (!entry) {
        entry = { date: key, webRuns: 0, webTokens: 0, ideRequests: 0, ideTokens: 0, evalRuns: 0 };
        days.set(key, entry);
      }
      return entry;
    };
    const runs = this.db
      .prepare("SELECT started_at, channel, total_tokens FROM runs WHERE started_at >= ?")
      .all(since) as unknown as { started_at: string; channel: string; total_tokens: number | null }[];
    for (const run of runs) {
      const entry = day(run.started_at);
      const tokens = Number(run.total_tokens ?? 0);
      if (run.channel === "eval") entry.evalRuns += 1;
      else if (run.channel === "ide") {
        // IDE 가상 Agent 실행 (게이트웨이 사용량에는 0토큰으로 기록되므로 여기서 더한다)
        entry.ideRequests += 1;
        entry.ideTokens += tokens;
      } else {
        entry.webRuns += 1;
        entry.webTokens += tokens;
      }
    }
    const usage = this.db
      .prepare("SELECT at, prompt_tokens, completion_tokens, endpoint FROM gateway_usage WHERE at >= ?")
      .all(since) as unknown as { at: string; prompt_tokens: number; completion_tokens: number; endpoint: string }[];
    for (const row of usage) {
      const entry = day(row.at);
      // 가상 Agent 요청은 위 runs에서 이미 셌으므로 0토큰 기록은 요청 수에서도 뺀다.
      if (Number(row.prompt_tokens) === 0 && Number(row.completion_tokens) === 0 && row.endpoint === "/v1/chat/completions") continue;
      entry.ideRequests += 1;
      entry.ideTokens += Number(row.prompt_tokens) + Number(row.completion_tokens);
    }
    return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  /** 종료 사유 분포·평균 속도 (대시보드) */
  runStats(since: string): { stopReasons: Record<string, number>; avgTokensPerSec: number | null; total: number } {
    const rows = this.db
      // [Phase 4] 품질 평가 실행(channel='eval')은 사용자 통계에서 뺀다.
      .prepare("SELECT stop_reason, count(*) AS n FROM runs WHERE started_at >= ? AND channel != 'eval' GROUP BY stop_reason")
      .all(since) as unknown as { stop_reason: string; n: number }[];
    const avg = this.db
      .prepare("SELECT avg(tokens_per_sec) AS v FROM runs WHERE started_at >= ? AND tokens_per_sec IS NOT NULL AND channel != 'eval'")
      .get(since) as { v: number | null };
    const stopReasons = Object.fromEntries(rows.map((r) => [r.stop_reason, Number(r.n)]));
    return {
      stopReasons,
      avgTokensPerSec: avg.v === null ? null : Number(avg.v),
      total: Object.values(stopReasons).reduce((a, b) => a + b, 0),
    };
  }
}
