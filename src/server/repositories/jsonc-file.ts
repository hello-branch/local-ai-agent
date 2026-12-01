/**
 * JSONC(주석 허용 JSON) 파일 읽기 도우미
 * =============================================================================
 * 설정 파일(config/*.jsonc)은 관리자가 직접 편집하므로 항목마다 설명 주석을 달 수 있도록
 * JSONC 형식을 쓴다. 표준 JSON.parse는 주석을 처리하지 못하므로
 * VS Code와 같은 파서(jsonc-parser, MIT)를 사용한다.
 *
 * 파일 수정 시각(mtime)을 기준으로 캐시해, 파일이 바뀌지 않았으면 다시 파싱하지 않는다.
 * → 설정 파일을 고치면 서버 재시작 없이 다음 요청부터 반영된다.
 *
 * 실행 중 설정 파일을 잘못 고친 경우(문법·값 오류)
 *   마지막으로 정상 읽은 값을 계속 쓰고 오류는 서버 로그에 남긴다(같은 파일 상태당 1회).
 *   모든 요청이 실패하는 것보다 이전 설정으로 계속 동작하는 편이 안전하기 때문이다.
 *   오류는 lastError로도 확인할 수 있다(ConfigService.fileError()).
 *   단, 처음 읽을 때부터 잘못되었으면 쓸 값이 없으므로 그대로 오류를 던진다.
 */
import fs from "node:fs";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import type { z } from "zod";
import { AppError } from "../errors";
import { formatZodIssues } from "../http/api-response";

/**
 * 파일 오프셋(문자 위치)을 "줄:칸" 형식으로 바꾼다. 파싱 오류 위치 안내용.
 */
function offsetToLineColumn(text: string, offset: number): string {
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  const column = offset - before.lastIndexOf("\n");
  return `${line}:${column}`;
}

/**
 * JSONC 파일을 읽어 Zod 스키마로 검증한 값을 돌려준다.
 * 파일 없음 / 문법 오류 / 스키마 위반 시 원인을 담은 AppError를 던진다.
 */
export function readJsoncFile<S extends z.ZodType>(filePath: string, schema: S): z.output<S> {
  if (!fs.existsSync(filePath)) {
    throw new AppError("NOT_FOUND", `설정 파일을 찾을 수 없습니다: ${filePath}`);
  }
  const text = fs.readFileSync(filePath, "utf8");

  // 1) 문법 검사: 주석·마지막 쉼표는 허용하고, 그 밖의 문법 오류는 위치와 함께 알린다.
  const errors: ParseError[] = [];
  const raw: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const detail = errors
      .map((e) => `${printParseErrorCode(e.error)} (${offsetToLineColumn(text, e.offset)})`)
      .join(", ");
    throw new AppError("VALIDATION_ERROR", `설정 파일 문법 오류: ${filePath} → ${detail}`);
  }

  // 2) 스키마 검사: 범위·형식 위반 항목을 모두 모아서 알린다.
  const result = schema.safeParse(raw ?? {});
  if (!result.success) {
    const issues = formatZodIssues(result.error);
    const summary = issues.map((i) => `${i.path}: ${i.message}`).join(" / ");
    throw new AppError("VALIDATION_ERROR", `설정 값 오류: ${filePath} → ${summary}`, issues);
  }
  return result.data;
}

/**
 * mtime 기반 캐시를 가진 JSONC 로더.
 * get()을 호출할 때마다 파일 수정 시각만 확인하고, 바뀐 경우에만 다시 읽는다.
 */
export class CachedJsoncFile<S extends z.ZodType> {
  private cached: { mtimeMs: number; value: z.output<S> } | null = null;
  /** 마지막으로 정상 읽은 값 (파일이 잘못되었을 때 대신 씀) */
  private lastGood: z.output<S> | null = null;
  /** 현재 파일 상태(mtime)의 오류 – 같은 상태에서는 다시 파싱·로그하지 않는다. */
  private failure: { mtimeMs: number; error: Error } | null = null;

  constructor(
    private readonly filePath: string,
    private readonly schema: S,
  ) {}

  /** 파일 경로 */
  get path(): string {
    return this.filePath;
  }

  /** 현재 파일의 오류 (정상이면 null). 마지막 정상 값으로 동작 중인지 알리는 용도 */
  get lastError(): Error | null {
    return this.failure?.error ?? null;
  }

  /** 최신 값을 돌려준다. (파일이 바뀌었으면 다시 파싱, 잘못되었으면 마지막 정상 값) */
  get(): z.output<S> {
    const stat = fs.statSync(this.filePath, { throwIfNoEntry: false });
    if (!stat) {
      // 파일이 사라진 경우도 잘못 고친 경우와 같게 처리한다. (mtime 대신 -1로 1회만 로그)
      return this.fallback(-1, new AppError("NOT_FOUND", `설정 파일을 찾을 수 없습니다: ${this.filePath}`));
    }
    if (this.cached && this.cached.mtimeMs === stat.mtimeMs) {
      return this.cached.value;
    }
    if (this.failure && this.failure.mtimeMs === stat.mtimeMs) {
      return this.fallback(stat.mtimeMs, this.failure.error);
    }
    let value: z.output<S>;
    try {
      value = readJsoncFile(this.filePath, this.schema);
    } catch (error) {
      return this.fallback(stat.mtimeMs, error instanceof Error ? error : new Error(String(error)));
    }
    this.cached = { mtimeMs: stat.mtimeMs, value };
    this.lastGood = value;
    if (this.failure) {
      console.info(`[config] 설정 파일 오류가 해결되었습니다: ${this.filePath}`);
      this.failure = null;
    }
    return value;
  }

  /** 읽기 실패 처리: 정상 값이 있으면 그 값을 돌려주고(로그는 파일 상태당 1회), 없으면 오류를 던진다. */
  private fallback(mtimeMs: number, error: Error): z.output<S> {
    const isNew = !this.failure || this.failure.mtimeMs !== mtimeMs;
    this.failure = { mtimeMs, error };
    // 첫 로드부터 실패: 쓸 값이 없으므로 그대로 던진다(시작 시 원인을 바로 보이게).
    if (this.lastGood === null) throw error;
    if (isNew) {
      console.error(`[config] 설정 파일을 읽지 못해 마지막 정상 설정으로 계속 동작합니다: ${error.message}`);
    }
    return this.lastGood;
  }
}
