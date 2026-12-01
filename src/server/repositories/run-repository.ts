/**
 * RunRepository – Agent 실행 기록 저장소
 * =============================================================================
 * 실행 1건이 끝날 때마다 요약(모델, 모드, 상한, 통계, 종료 사유, Tool 호출 목록)을 남긴다.
 * 문제 분석과 모델 비교, 상한값 조정의 근거 자료로 쓴다. (설계서 §13 runs, audit_logs)
 *
 * Phase 1: data/logs/runs-YYYY-MM-DD.jsonl 파일에 한 줄씩 추가(JSON Lines)
 *          - 외부 DB 없이 바로 쓸 수 있고, 메모장·엑셀·DuckDB로 바로 열어 볼 수 있다.
 * Phase 3: SQLite runs / audit_logs 테이블로 옮기고 트랜잭션으로 함께 기록한다.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { AgentMode } from "@/shared/schemas/agent";
import type { EffectiveLimits, RunStats, StopReason } from "@/shared/types/agent-events";

/** Tool 호출 감사 기록 1건 */
export interface ToolAuditRecord {
  callId: string;
  name: string;
  /** 모델이 보낸 인자 (원본) */
  arguments: unknown;
  ok: boolean;
  durationMs: number;
  /** 결과 앞부분 (로그 크기 제한을 위해 최대 500자) */
  outputPreview: string;
}

/** 실행 기록 1건 */
export interface RunRecord {
  runId: string;
  /** [Phase 3] 실행한 사용자 */
  userId?: string | null;
  /** 요청 경로: 웹 UI / IDE 게이트웨이 / [Phase 4] 품질 평가 */
  channel: "web" | "ide" | "eval";
  startedAt: string;
  finishedAt: string;
  modelId: string;
  mode: AgentMode;
  limits: EffectiveLimits;
  stats: RunStats;
  stopReason: StopReason;
  summarized: boolean;
  errorMessage?: string;
  /** 사용자 질문 앞부분 (개인정보·로그 크기를 고려해 최대 200자) */
  questionPreview: string;
  tools: ToolAuditRecord[];
}

export interface RunRepository {
  save(record: RunRecord): Promise<void>;
}

/** JSON Lines 파일 구현 */
export class JsonlRunRepository implements RunRepository {
  constructor(private readonly logsDir: string) {}

  async save(record: RunRecord): Promise<void> {
    // 날짜별 파일로 나눠 파일 하나가 너무 커지지 않게 한다. (로컬 시간 기준 날짜)
    const date = new Date(record.startedAt);
    const day = [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"),
    ].join("-");
    const file = path.join(this.logsDir, `runs-${day}.jsonl`);

    await fs.mkdir(this.logsDir, { recursive: true });
    // appendFile은 한 줄 단위로 덧붙이므로 동시에 여러 실행이 끝나도 줄이 섞이지 않는다.
    await fs.appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
  }
}

/** 테스트용: 메모리에 쌓아 두는 구현 */
export class InMemoryRunRepository implements RunRepository {
  readonly records: RunRecord[] = [];

  async save(record: RunRecord): Promise<void> {
    this.records.push(record);
  }
}
