/**
 * 감사 로그·실행 기록 삭제 (DELETE /api/admin/logs → AuditRepository.purge)
 *   - 기간 지정 삭제는 기준 시각보다 오래된 기록만 지운다.
 *   - 대상(audit / runs / all)별로 해당 테이블만 지운다.
 *   - 전체 초기화 뒤에도 "삭제 기록"(admin, logs.purge) 한 건은 남는다.
 *   - 입력 검증: 대상 필수, 일수는 1 이상 정수
 */
import { describe, expect, it } from "vitest";
import { AppDatabase } from "@/server/db/database";
import { AuditRepository } from "@/server/repositories/audit-repository";
import type { RunRecord } from "@/server/repositories/run-repository";
import { logPurgeSchema } from "@/shared/schemas/admin";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1_000).toISOString();

function runRecord(runId: string, startedAt: string): RunRecord {
  return {
    runId,
    userId: null,
    channel: "web",
    startedAt,
    finishedAt: startedAt,
    modelId: "m",
    mode: "general",
    limits: {} as RunRecord["limits"],
    stats: {
      iterations: 1,
      toolCalls: 0,
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      elapsedMs: 100,
      queueWaitMs: 0,
      lastTokensPerSec: null,
    } as unknown as RunRecord["stats"],
    stopReason: "completed",
    summarized: false,
    questionPreview: "질문",
    tools: [],
  };
}

/** 오래된 기록 2건·최근 기록 1건씩 넣은 저장소 */
async function seeded() {
  const database = new AppDatabase(":memory:");
  const repo = new AuditRepository(database);
  for (const [id, at] of [
    ["old-1", daysAgo(100)],
    ["old-2", daysAgo(40)],
    ["new-1", daysAgo(1)],
  ] as const) {
    await repo.save(runRecord(id, at));
    database.db
      .prepare("INSERT INTO audit_logs (at, user_id, kind, action, ok) VALUES (?, NULL, 'auth', ?, 1)")
      .run(at, `login-${id}`);
  }
  const count = (table: "runs" | "audit_logs") =>
    Number((database.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  return { database, repo, count };
}

describe("감사 로그·실행 기록 삭제", () => {
  it("기간을 지정하면 그보다 오래된 기록만 지운다", async () => {
    const { repo, count } = await seeded();
    const result = repo.purge({ target: "all", olderThanDays: 30 }, { userId: null }, NOW);
    expect(result).toEqual({ auditLogs: 2, runs: 2 });
    expect(count("runs")).toBe(1);
    // 최근 감사 로그 1건 + 삭제 기록 1건
    expect(count("audit_logs")).toBe(2);
  });

  it("대상에 해당하는 테이블만 지운다", async () => {
    const { repo, count } = await seeded();
    expect(repo.purge({ target: "runs" }, { userId: null }, NOW)).toEqual({ auditLogs: 0, runs: 3 });
    expect(count("runs")).toBe(0);
    expect(count("audit_logs")).toBe(4); // 기존 3건 + 삭제 기록

    const again = await seeded();
    expect(again.repo.purge({ target: "audit" }, { userId: null }, NOW)).toEqual({ auditLogs: 3, runs: 0 });
    expect(again.count("runs")).toBe(3);
  });

  it("전체 초기화 뒤에도 누가 무엇을 지웠는지는 남는다", async () => {
    const { repo } = await seeded();
    repo.purge({ target: "all" }, { userId: null, ip: "127.0.0.1" }, NOW);
    const remaining = repo.list({ limit: 10 });
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ kind: "admin", action: "logs.purge", target: "all", ip: "127.0.0.1" });
    expect(remaining[0]!.detail).toMatchObject({ olderThanDays: null, deleted: { auditLogs: 3, runs: 3 } });
  });

  it("입력을 검증한다", () => {
    expect(logPurgeSchema.safeParse({ target: "all" }).success).toBe(true);
    expect(logPurgeSchema.safeParse({ target: "runs", olderThanDays: 30 }).success).toBe(true);
    expect(logPurgeSchema.safeParse({}).success).toBe(false);
    expect(logPurgeSchema.safeParse({ target: "users" }).success).toBe(false);
    expect(logPurgeSchema.safeParse({ target: "audit", olderThanDays: 0 }).success).toBe(false);
    expect(logPurgeSchema.safeParse({ target: "audit", olderThanDays: 1.5 }).success).toBe(false);
  });
});
