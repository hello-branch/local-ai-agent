/**
 * 로그 파일 보존 기간 관리
 * =============================================================================
 * llama-server 계열 로그(data/logs)는 계속 쌓이면 디스크를 채우므로 날짜별 파일로 나누고,
 * 보존 기간(기본 5일)이 지난 파일은 자동으로 지운다.
 *
 * 날짜별 파일 이름
 *   llama-server-2026-11-30.log  ← dailyLogFileName("llama-server", 오늘)
 *   하루가 바뀌면 다음 줄부터 새 날짜 파일에 쓴다(llama-process.ts).
 *
 * 삭제 기준
 *   "마지막으로 기록한 시각(mtime)"이 보존 기간보다 오래된 .log/.jsonl 파일.
 *   - 파일 이름의 날짜가 아니라 mtime을 보는 이유: 자정을 넘겨 계속 기록 중인 파일이나
 *     이전 버전이 만든 날짜 없는 파일(llama-server.log)도 같은 규칙으로 정리하기 위해서다.
 *   - 로그 폴더 바로 아래 파일만 본다(하위 폴더·다른 확장자는 건드리지 않음).
 *
 * 실행 시점: 서버 시작 시 1회 + 6시간마다 (startLogRetention)
 */
import fs from "node:fs";
import path from "node:path";

/** 기본 보존 기간(일) */
export const DEFAULT_LOG_RETENTION_DAYS = 5;

/** 정리 주기 – 하루에 몇 번만 돌면 충분하다 */
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1_000;

/** 정리 대상 확장자 */
const LOG_EXTENSIONS = new Set([".log", ".jsonl"]);

const DAY_MS = 24 * 60 * 60 * 1_000;

/** 로컬 시간 기준 YYYY-MM-DD (로그 파일 날짜는 사용자가 보는 달력과 같아야 하므로 UTC가 아닌 로컬) */
export function localDateStamp(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** 날짜별 로그 파일 이름 (예: llama-server-2026-11-30.log) */
export function dailyLogFileName(name: string, date: Date): string {
  return `${name}-${localDateStamp(date)}.log`;
}

/**
 * 날짜별 로그 파일에 이어 쓰는 작성기.
 * 자정이 지나면 다음 쓰기부터 새 날짜 파일로 넘어가므로, 오래 켜 둔 llama-server의 로그도
 * 하루 단위로 나뉘어 보존 기간이 지나면 지워진다.
 * 파일을 열지 못해도 예외를 던지지 않는다(로그 때문에 모델 실행이 실패하면 안 되므로).
 */
export class DailyLogWriter {
  private stream: fs.WriteStream | null = null;
  private day: string | null = null;
  private closed = false;

  /**
   * @param getDir 로그 폴더 (설정 변경을 반영하도록 함수로 받음)
   * @param name   파일 이름 앞부분 (예: "llama-server")
   * @param now    현재 시각 (테스트용)
   */
  constructor(
    private readonly getDir: () => string,
    private readonly name: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  write(text: string): void {
    if (this.closed) return;
    const date = this.now();
    const day = localDateStamp(date);
    if (day !== this.day) {
      this.stream?.end();
      this.stream = this.open(date);
      this.day = day;
    }
    this.stream?.write(text);
  }

  /** 닫기 (이후 쓰기는 무시) */
  end(): void {
    this.closed = true;
    this.stream?.end();
    this.stream = null;
  }

  private open(date: Date): fs.WriteStream | null {
    try {
      const dir = this.getDir();
      fs.mkdirSync(dir, { recursive: true });
      const stream = fs.createWriteStream(path.join(dir, dailyLogFileName(this.name, date)), { flags: "a" });
      // 디스크 가득 참 등 쓰기 오류가 처리되지 않은 예외로 서버를 죽이지 않게 한다.
      stream.on("error", () => undefined);
      return stream;
    } catch {
      return null;
    }
  }
}

/** 정리 결과 */
export interface LogCleanupResult {
  deleted: string[];
  /** 지우지 못한 파일 (다른 프로세스가 열고 있는 경우 등) */
  failed: { file: string; reason: string }[];
}

/**
 * 보존 기간이 지난 로그 파일을 지운다.
 * 폴더가 없거나 읽을 수 없으면 아무것도 하지 않는다(서버 동작에 영향을 주지 않도록).
 *
 * @param dir           로그 폴더
 * @param retentionDays 보존 기간(일). 0 이하이면 정리하지 않는다(무기한 보존).
 * @param now           현재 시각 (테스트용)
 */
export function cleanupOldLogs(dir: string, retentionDays: number, now: number = Date.now()): LogCleanupResult {
  const result: LogCleanupResult = { deleted: [], failed: [] };
  if (!(retentionDays > 0)) return result;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return result;
  }

  const cutoff = now - retentionDays * DAY_MS;
  for (const entry of entries) {
    if (!entry.isFile() || !LOG_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
    const file = path.join(dir, entry.name);
    try {
      if (fs.statSync(file).mtimeMs >= cutoff) continue;
      fs.unlinkSync(file);
      result.deleted.push(entry.name);
    } catch (error) {
      // Windows에서 다른 프로세스가 연 파일은 지울 수 없다(EBUSY/EPERM). 다음 주기에 다시 시도한다.
      result.failed.push({ file: entry.name, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

/**
 * 로그 정리 주기 실행을 시작한다. (서버 시작 시 1회 즉시 실행)
 * 설정 변경(폴더·보존 기간)을 반영하도록 값 대신 함수를 받는다.
 * @returns 주기 실행을 멈추는 함수
 */
export function startLogRetention(getDir: () => string, getRetentionDays: () => number): () => void {
  const run = () => {
    const { deleted, failed } = cleanupOldLogs(getDir(), getRetentionDays());
    if (deleted.length > 0) console.info(`[logs] 보존 기간이 지난 로그 ${deleted.length}개를 지웠습니다: ${deleted.join(", ")}`);
    for (const f of failed) console.warn(`[logs] 로그 파일을 지우지 못했습니다(다음 주기에 다시 시도): ${f.file} – ${f.reason}`);
  };
  run();
  const timer = setInterval(run, CLEANUP_INTERVAL_MS);
  // 정리 타이머 때문에 프로세스가 종료되지 않는 일이 없도록 한다.
  timer.unref();
  return () => clearInterval(timer);
}
