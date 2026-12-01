/**
 * 로그 파일 보존 기간(기본 5일) 테스트
 * - 날짜별 파일 이름, 자정이 지나면 새 파일로 넘어가기
 * - 마지막 기록 시각(mtime)이 보존 기간보다 오래된 .log/.jsonl만 삭제
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupOldLogs,
  DailyLogWriter,
  dailyLogFileName,
  DEFAULT_LOG_RETENTION_DAYS,
} from "@/server/logs/log-retention";

const DAY_MS = 24 * 60 * 60 * 1_000;
const dirs: string[] = [];

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laa-logs-"));
  dirs.push(dir);
  return dir;
}

/** 파일을 만들고 mtime을 now - ageDays로 맞춘다. */
function touch(dir: string, name: string, ageDays: number, now: number): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "x");
  const time = new Date(now - ageDays * DAY_MS);
  fs.utimesSync(file, time, time);
  return file;
}

/** 스트림이 디스크에 다 쓸 때까지 잠시 기다린다. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 50));

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe("로그 보존 기간", () => {
  it("기본 보존 기간은 5일이다", () => {
    expect(DEFAULT_LOG_RETENTION_DAYS).toBe(5);
  });

  it("날짜별 파일 이름은 로컬 날짜를 쓴다", () => {
    expect(dailyLogFileName("llama-server", new Date(2026, 10, 30, 23, 59))).toBe("llama-server-2026-11-30.log");
    expect(dailyLogFileName("llama-embedding", new Date(2026, 0, 5, 0, 1))).toBe("llama-embedding-2026-01-05.log");
  });

  it("5일이 지난 .log/.jsonl만 지우고 나머지는 남긴다", () => {
    const dir = makeDir();
    const now = Date.now();
    touch(dir, "llama-server-old.log", 6, now);
    touch(dir, "llama-server.log", 5.1, now); // 이전 버전이 만든 날짜 없는 파일도 대상
    touch(dir, "runs-old.jsonl", 10, now);
    touch(dir, "llama-server-recent.log", 4.9, now);
    touch(dir, "llama-server-today.log", 0, now);
    touch(dir, "notes.txt", 30, now); // 다른 확장자는 건드리지 않음
    fs.mkdirSync(path.join(dir, "sub.log")); // 폴더는 건드리지 않음

    const result = cleanupOldLogs(dir, 5, now);

    expect(result.deleted.sort()).toEqual(["llama-server-old.log", "llama-server.log", "runs-old.jsonl"]);
    expect(result.failed).toEqual([]);
    expect(fs.readdirSync(dir).sort()).toEqual(["llama-server-recent.log", "llama-server-today.log", "notes.txt", "sub.log"]);
  });

  it("보존 기간이 0 이하이면 아무것도 지우지 않는다(무기한 보존)", () => {
    const dir = makeDir();
    const now = Date.now();
    touch(dir, "old.log", 100, now);
    expect(cleanupOldLogs(dir, 0, now).deleted).toEqual([]);
    expect(fs.existsSync(path.join(dir, "old.log"))).toBe(true);
  });

  it("폴더가 없으면 오류 없이 넘어간다", () => {
    expect(cleanupOldLogs(path.join(os.tmpdir(), "laa-no-such-dir-xyz"), 5)).toEqual({ deleted: [], failed: [] });
  });

  it("DailyLogWriter는 자정이 지나면 새 날짜 파일에 쓴다", async () => {
    const dir = makeDir();
    let now = new Date(2026, 10, 30, 23, 59, 58);
    const writer = new DailyLogWriter(() => dir, "llama-server", () => now);

    writer.write("first\n");
    now = new Date(2026, 11, 1, 0, 0, 1);
    writer.write("second\n");
    writer.end();
    writer.write("ignored\n"); // 닫은 뒤 쓰기는 무시
    await flush();

    expect(fs.readFileSync(path.join(dir, "llama-server-2026-11-30.log"), "utf8")).toBe("first\n");
    expect(fs.readFileSync(path.join(dir, "llama-server-2026-12-01.log"), "utf8")).toBe("second\n");
  });
});
