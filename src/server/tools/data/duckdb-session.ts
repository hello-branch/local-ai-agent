/**
 * DuckDB 세션 – 데이터 Tool용 격리 실행 환경 (설계서 §8.3 describe_data / query_data)
 * =============================================================================
 * 모델이 작성한 SQL을 안전하게 실행하기 위한 규칙
 *
 *   1) 질의마다 새 메모리 DB(:memory:)를 만들고 끝나면 닫는다. → 질의 간 상태 공유 없음
 *   2) 파일은 "서버가 검증한 경로"로만 불러온다.
 *      모델은 SQL 안에서 파일 경로를 직접 쓰지 않고, 서버가 만들어 둔 테이블 별칭(alias)만 쓴다.
 *   3) 파일을 테이블로 불러온 뒤 외부 접근을 끈다.
 *        SET enable_external_access = false  → 이후 read_csv('C:/...') 같은 파일 읽기·쓰기 차단
 *        SET lock_configuration = true       → 모델 SQL이 위 설정을 되돌리지 못하게 잠금
 *   4) SQL은 문장 1개, SELECT 계열만 허용한다. (COPY, INSTALL, ATTACH, CREATE 등 차단)
 *   5) 결과 행 수를 제한하고, 중단 신호가 오면 connection.interrupt()로 즉시 멈춘다.
 *
 * 인코딩: 한국 환경의 CSV는 CP949(EUC-KR)인 경우가 많다.
 *         DuckDB 기본 빌드는 UTF-8만 읽으므로, UTF-8이 아니면 임시 UTF-8 사본을 만들어 읽는다.
 *
 * XLSX: DuckDB excel 확장이 필요하다. 폐쇄망은 자동 설치가 불가하므로 외부망에서 받은
 *       확장 파일을 data.extensionDir에 반입해야 한다. (bin/README.md 참고)
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DuckDBInstance, StatementType, type DuckDBConnection } from "@duckdb/node-api";
import type { AgentConfig } from "@/shared/schemas/config";
import { ToolError } from "../tool-error";
import { decodeText } from "../builtin/text-file";

/** 지원 파일 형식 → DuckDB 읽기 함수 */
const READERS: Record<string, (quotedPath: string) => string> = {
  ".csv": (p) => `read_csv_auto(${p}, sample_size = 20000)`,
  ".tsv": (p) => `read_csv_auto(${p}, delim = '\t', sample_size = 20000)`,
  ".txt": (p) => `read_csv_auto(${p}, sample_size = 20000)`,
  ".parquet": (p) => `read_parquet(${p})`,
  ".json": (p) => `read_json_auto(${p})`,
  ".jsonl": (p) => `read_json_auto(${p}, format = 'newline_delimited')`,
  ".ndjson": (p) => `read_json_auto(${p}, format = 'newline_delimited')`,
  ".xlsx": (p) => `read_xlsx(${p}, header = true)`,
};

/** 지원 확장자 목록 (Tool 설명·오류 안내용) */
export const SUPPORTED_DATA_EXTENSIONS = Object.keys(READERS);

/** SQL 문자열 리터럴로 안전하게 감싸기 (작은따옴표 이스케이프) */
function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** 테이블 별칭 검증: 영문·숫자·밑줄만 허용 (SQL 식별자 주입 방지) */
export const TABLE_ALIAS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** 질의 결과 */
export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  /** 결과가 maxRows를 넘어 잘렸는지 */
  truncated: boolean;
}

export class DuckDbSession {
  private constructor(
    private readonly instance: DuckDBInstance,
    private readonly connection: DuckDBConnection,
    private readonly tempFiles: string[],
  ) {}

  /** 새 세션 생성 (메모리 DB, 스레드·메모리 제한, 확장 자동 설치 금지) */
  static async create(config: AgentConfig["data"], extensionDir: string): Promise<DuckDbSession> {
    const instance = await DuckDBInstance.create(":memory:", {
      threads: String(config.threads),
      memory_limit: config.memoryLimit,
      // 폐쇄망: 인터넷에서 확장을 내려받으려는 시도를 막고, 반입한 확장 폴더만 사용
      autoinstall_known_extensions: "false",
      autoload_known_extensions: "true",
      extension_directory: extensionDir,
    });
    const connection = await instance.connect();
    return new DuckDbSession(instance, connection, []);
  }

  /** bindAbort로 등록한 리스너 해제 함수 (close에서 호출) */
  private unbindAbort: (() => void) | null = null;
  /** 연결을 이미 닫았는지 (닫힌 연결에 interrupt를 부르지 않기 위해) */
  private closed = false;

  /**
   * 중단 신호 연결: 중단 시 실행 중인 질의를 즉시 멈춘다.
   * 세션이 끝난 뒤에도 리스너가 남아 있으면 ToolService의 AbortSignal.timeout이 나중에 발동해
   * 이미 닫힌 연결에 interrupt()를 부르게 되므로, close()에서 반드시 해제한다.
   */
  bindAbort(signal: AbortSignal): void {
    this.unbindAbort?.();
    const onAbort = () => {
      if (this.closed) return;
      try {
        this.connection.interrupt();
      } catch {
        // 연결이 이미 정리되는 중이면 중단할 질의도 없으므로 무시한다.
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    this.unbindAbort = () => signal.removeEventListener("abort", onAbort);
  }

  /**
   * 데이터 파일을 테이블로 불러온다.
   * @param alias        SQL에서 쓸 테이블 이름
   * @param absolutePath 경로 검사를 통과한 파일 절대 경로
   * @param maxBytes     허용 최대 파일 크기
   */
  async loadTable(alias: string, absolutePath: string, maxBytes: number): Promise<void> {
    if (!TABLE_ALIAS_PATTERN.test(alias)) {
      throw new ToolError("INVALID_ARGUMENTS", `테이블 별칭은 영문·숫자·밑줄만 쓸 수 있습니다: ${alias}`);
    }
    const ext = path.extname(absolutePath).toLowerCase();
    const reader = READERS[ext];
    if (!reader) {
      throw new ToolError(
        "UNSUPPORTED",
        `지원하지 않는 데이터 형식입니다(${ext || "확장자 없음"}). 지원: ${SUPPORTED_DATA_EXTENSIONS.join(", ")}`,
      );
    }
    const stat = await fs.stat(absolutePath).catch(() => null);
    if (!stat?.isFile()) throw new ToolError("NOT_FOUND", `파일이 없습니다: ${path.basename(absolutePath)}`);
    if (stat.size > maxBytes) {
      throw new ToolError("TOO_LARGE", `파일이 너무 큽니다(${(stat.size / 1024 / 1024).toFixed(1)}MB). 설정 data.maxFileSizeMb를 확인하세요.`);
    }

    const sourcePath = [".csv", ".tsv", ".txt"].includes(ext) ? await this.ensureUtf8(absolutePath) : absolutePath;
    try {
      await this.connection.run(
        `CREATE TABLE "${alias}" AS SELECT * FROM ${reader(quoteLiteral(sourcePath))}`,
      );
    } catch (error) {
      const message = (error as Error).message;
      if (ext === ".xlsx" && /excel|read_xlsx/i.test(message)) {
        throw new ToolError(
          "UNSUPPORTED",
          "XLSX를 읽으려면 DuckDB excel 확장이 필요합니다(관리자: bin/duckdb-extensions에 반입). 임시로 CSV로 저장해 사용하세요.",
        );
      }
      throw new ToolError("EXECUTION_ERROR", `파일을 불러오지 못했습니다(${path.basename(absolutePath)}): ${message}`);
    }
  }

  /** CSV가 UTF-8이 아니면(CP949 등) UTF-8 임시 사본을 만들어 그 경로를 돌려준다. */
  private async ensureUtf8(filePath: string): Promise<string> {
    const buffer = await fs.readFile(filePath);
    const decoded = decodeText(buffer);
    if (decoded.encoding === "utf-8") return filePath;
    const tempPath = path.join(os.tmpdir(), `laa-${randomUUID()}.csv`);
    await fs.writeFile(tempPath, decoded.text, "utf8");
    this.tempFiles.push(tempPath);
    return tempPath;
  }

  /** 파일 로드가 끝난 뒤 호출: 외부 파일 접근 차단 + 설정 잠금 */
  async lockDown(): Promise<void> {
    await this.connection.run("SET enable_external_access = false");
    await this.connection.run("SET lock_configuration = true");
  }

  /** 테이블 구조 (열 이름·형식) */
  async describe(alias: string): Promise<{ column: string; type: string }[]> {
    const reader = await this.connection.runAndReadAll(`DESCRIBE "${alias}"`);
    return reader.getRowObjectsJson().map((row) => ({
      column: String(row.column_name),
      type: String(row.column_type),
    }));
  }

  /** 행 수 */
  async count(alias: string): Promise<number> {
    const reader = await this.connection.runAndReadAll(`SELECT count(*) AS n FROM "${alias}"`);
    return Number(reader.getRowObjectsJson()[0]?.n ?? 0);
  }

  /**
   * 모델이 작성한 SQL 실행 (읽기 전용 SELECT 1문장만 허용)
   * @param maxRows 결과 최대 행 수
   */
  async query(sql: string, maxRows: number): Promise<QueryResult> {
    // 끝의 세미콜론은 제거 (하위 질의로 감싸기 위해)
    const cleaned = sql.trim().replace(/;+\s*$/, "");

    // 1) 문장 수 검사: 여러 문장을 이어 붙여 우회하는 것을 막는다.
    let extracted;
    try {
      extracted = await this.connection.extractStatements(cleaned);
    } catch (error) {
      throw new ToolError("INVALID_ARGUMENTS", `SQL 문법 오류: ${(error as Error).message}`);
    }
    if (extracted.count !== 1) {
      throw new ToolError("INVALID_ARGUMENTS", "SQL은 SELECT 문 1개만 실행할 수 있습니다.");
    }

    // 2) 문장 종류 검사: DuckDB 파서가 판단한 종류가 SELECT여야 한다. (WITH … SELECT 포함)
    try {
      const prepared = await extracted.prepare(0);
      if (prepared.statementType !== StatementType.SELECT) {
        throw new ToolError("INVALID_ARGUMENTS", "읽기 전용 SELECT 문만 실행할 수 있습니다(수정·생성·설정 변경 불가).");
      }
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw new ToolError("EXECUTION_ERROR", `SQL 오류: ${(error as Error).message}`);
    }

    // 3) 실행: 하위 질의로 감싸 행 수를 제한한다. (maxRows+1개를 받아 잘림 여부 판단)
    try {
      const reader = await this.connection.runAndReadAll(
        `SELECT * FROM (${cleaned}) AS laa_q LIMIT ${maxRows + 1}`,
      );
      const rows = reader.getRowObjectsJson() as Record<string, unknown>[];
      return {
        columns: reader.columnNames(),
        rows: rows.slice(0, maxRows),
        truncated: rows.length > maxRows,
      };
    } catch (error) {
      const message = (error as Error).message;
      if (/interrupt/i.test(message)) throw new ToolError("CANCELLED", "질의가 중단되었습니다.");
      throw new ToolError("EXECUTION_ERROR", `SQL 실행 오류: ${message}`);
    }
  }

  /** 세션 종료 및 임시 파일 정리 (반드시 finally에서 호출) */
  async close(): Promise<void> {
    // 중단 리스너를 먼저 떼고 닫힘 표시를 한다. (이후 발동하는 중단 신호는 무시)
    this.unbindAbort?.();
    this.unbindAbort = null;
    if (this.closed) return;
    this.closed = true;
    try {
      this.connection.closeSync();
      this.instance.closeSync();
    } finally {
      await Promise.all(this.tempFiles.map((file) => fs.rm(file, { force: true })));
    }
  }
}

/** 결과 행을 마크다운 표로 변환 (모델이 읽기 쉬운 형식, 셀은 100자까지) */
export function rowsToMarkdown(columns: string[], rows: Record<string, unknown>[]): string {
  const cell = (value: unknown): string => {
    const text = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    const oneLine = text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
    return oneLine.length > 100 ? `${oneLine.slice(0, 100)}…` : oneLine;
  };
  const header = `| ${columns.join(" | ")} |`;
  const divider = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${columns.map((c) => cell(row[c])).join(" | ")} |`);
  return [header, divider, ...body].join("\n");
}
