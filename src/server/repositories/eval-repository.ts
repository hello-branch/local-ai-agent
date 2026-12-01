/**
 * EvalRepository – 품질 평가 실행·문항 결과 저장 (설계서 §12) – [Phase 4]
 * =============================================================================
 * 테이블: eval_runs(실행 1건), eval_results(문항별 결과) – database.ts 마이그레이션 v3
 */
import type { EvalCaseResult, EvalRunInfo, EvalRunStatus, EvalSetName, EvalSetSummary } from "@/shared/schemas/admin";
import type { AppDatabase } from "../db/database";

interface RunRow {
  id: string;
  started_by: string | null;
  username: string | null;
  model_id: string | null;
  sets: string;
  status: EvalRunStatus;
  total: number;
  done: number;
  started_at: string;
  finished_at: string | null;
  summary: string | null;
  error: string | null;
}

interface ResultRow {
  set_name: EvalSetName;
  case_id: string;
  passed: number;
  scores: string;
  question: string;
  answer: string;
  tools: string;
  stop_reason: string | null;
  duration_ms: number;
  tokens: number;
  error: string | null;
}

const toRun = (row: RunRow): EvalRunInfo => ({
  id: row.id,
  modelId: row.model_id,
  sets: JSON.parse(row.sets) as EvalSetName[],
  status: row.status,
  total: Number(row.total),
  done: Number(row.done),
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  startedBy: row.username,
  summary: row.summary ? (JSON.parse(row.summary) as EvalSetSummary[]) : null,
  error: row.error,
});

const RUN_SELECT = `SELECT r.*, u.username FROM eval_runs r LEFT JOIN users u ON u.id = r.started_by`;

export class EvalRepository {
  constructor(private readonly database: AppDatabase) {}

  private get db() {
    return this.database.db;
  }

  createRun(input: { id: string; startedBy: string | null; modelId: string | null; sets: EvalSetName[]; total: number }): void {
    this.db
      .prepare("INSERT INTO eval_runs (id, started_by, model_id, sets, status, total, done, started_at) VALUES (?, ?, ?, ?, 'running', ?, 0, ?)")
      .run(input.id, input.startedBy, input.modelId, JSON.stringify(input.sets), input.total, new Date().toISOString());
  }

  /** 문항 결과 추가 + 진행 수 증가 (트랜잭션) */
  addResult(runId: string, result: EvalCaseResult): void {
    this.database.transaction(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO eval_results
             (run_id, set_name, case_id, passed, scores, question, answer, tools, stop_reason, duration_ms, tokens, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          result.set,
          result.caseId,
          result.passed ? 1 : 0,
          JSON.stringify(result.scores),
          result.question,
          result.answer,
          JSON.stringify(result.tools),
          result.stopReason,
          result.durationMs,
          result.tokens,
          result.error,
        );
      this.db.prepare("UPDATE eval_runs SET done = done + 1 WHERE id = ?").run(runId);
    });
  }

  /** 실행 종료 기록 */
  finishRun(runId: string, status: EvalRunStatus, summary: EvalSetSummary[] | null, error: string | null): void {
    this.db
      .prepare("UPDATE eval_runs SET status = ?, finished_at = ?, summary = ?, error = ? WHERE id = ?")
      .run(status, new Date().toISOString(), summary ? JSON.stringify(summary) : null, error, runId);
  }

  getRun(id: string): EvalRunInfo | null {
    const row = this.db.prepare(`${RUN_SELECT} WHERE r.id = ?`).get(id) as unknown as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  listRuns(limit = 20): EvalRunInfo[] {
    return (this.db.prepare(`${RUN_SELECT} ORDER BY r.started_at DESC LIMIT ?`).all(limit) as unknown as RunRow[]).map(toRun);
  }

  getResults(runId: string): EvalCaseResult[] {
    return (
      this.db
        .prepare("SELECT * FROM eval_results WHERE run_id = ? ORDER BY set_name, case_id")
        .all(runId) as unknown as ResultRow[]
    ).map((row) => ({
      set: row.set_name,
      caseId: row.case_id,
      passed: Number(row.passed) === 1,
      scores: JSON.parse(row.scores) as Record<string, boolean | null>,
      question: row.question,
      answer: row.answer,
      tools: JSON.parse(row.tools) as { name: string; ok: boolean }[],
      stopReason: row.stop_reason,
      durationMs: Number(row.duration_ms),
      tokens: Number(row.tokens),
      error: row.error,
    }));
  }

  /** 서버가 평가 도중 꺼졌던 실행을 "중단"으로 정리 (서버 시작 시) */
  markInterrupted(): number {
    const result = this.db
      .prepare("UPDATE eval_runs SET status = 'cancelled', finished_at = ?, error = '서버가 다시 시작되어 중단되었습니다.' WHERE status = 'running'")
      .run(new Date().toISOString());
    return Number(result.changes);
  }
}
