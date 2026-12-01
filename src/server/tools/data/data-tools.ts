/**
 * 데이터 Tool: describe_data, query_data (설계서 §8.3)
 * =============================================================================
 * CSV / TSV / Parquet / JSON(L) / XLSX(확장 반입 시) 파일을 DuckDB로 분석한다.
 * 작은 모델은 숫자 집계·정렬을 직접 하면 자주 틀리므로, 계산은 SQL에 맡기고
 * 모델은 "어떤 SQL을 쓸지"와 "결과를 어떻게 설명할지"만 담당하게 한다.
 *
 * 권장 사용 순서 (Tool 설명에 명시)
 *   1) list_files로 파일 위치 확인
 *   2) describe_data로 열 이름·형식·샘플 확인
 *   3) query_data로 SQL 집계
 */
import { z } from "zod";
import { resolveToolPath, toToolRelative } from "../path-guard";
import { ToolError } from "../tool-error";
import { defineTool, type ToolContext } from "../types";
import { DuckDbSession, rowsToMarkdown, SUPPORTED_DATA_EXTENSIONS, TABLE_ALIAS_PATTERN } from "./duckdb-session";

/** 세션을 만들고, 작업이 끝나면 반드시 닫는다. */
async function withSession<T>(context: ToolContext, work: (session: DuckDbSession) => Promise<T>): Promise<T> {
  const session = await DuckDbSession.create(context.config.data, context.paths.duckdbExtensionDir);
  session.bindAbort(context.signal);
  try {
    return await work(session);
  } finally {
    await session.close();
  }
}

// -----------------------------------------------------------------------------
// describe_data
// -----------------------------------------------------------------------------

export const describeDataTool = defineTool({
  name: "describe_data",
  description: `데이터 파일(${SUPPORTED_DATA_EXTENSIONS.join(", ")})의 열 이름·데이터 형식·전체 행 수·앞부분 샘플 5행을 보여 준다. query_data로 SQL을 쓰기 전에 반드시 먼저 사용해 정확한 열 이름을 확인한다.`,
  riskLevel: "safe",
  inputSchema: z.object({
    path: z.string().min(1).describe("데이터 파일 경로(작업 폴더 기준)"),
  }),
  async execute({ path: userPath }, context) {
    const absolute = resolveToolPath(context.workspace, userPath);
    const maxBytes = context.config.data.maxFileSizeMb * 1024 * 1024;

    return withSession(context, async (session) => {
      await session.loadTable("t", absolute, maxBytes);
      await session.lockDown();
      // 같은 연결에서는 질의를 하나씩 순서대로 실행한다. (동시 실행 불가)
      const columns = await session.describe("t");
      const rowCount = await session.count("t");
      const sample = await session.query("SELECT * FROM t LIMIT 5", 5);

      const columnLines = columns.map((c) => `- ${c.column}: ${c.type}`).join("\n");
      return [
        `파일: ${toToolRelative(context.workspace, absolute)}`,
        `전체 행 수: ${rowCount.toLocaleString("ko-KR")}`,
        `열 ${columns.length}개:`,
        columnLines,
        "",
        "샘플(앞 5행):",
        rowsToMarkdown(sample.columns, sample.rows),
        "",
        '※ query_data에서 열 이름에 공백·한글·특수문자가 있으면 큰따옴표로 감싼다. 예: SELECT "매출액" FROM t',
      ].join("\n");
    });
  },
});

// -----------------------------------------------------------------------------
// query_data
// -----------------------------------------------------------------------------

export const queryDataTool = defineTool({
  name: "query_data",
  description:
    "데이터 파일을 테이블로 불러와 DuckDB SQL(SELECT 1문장, 읽기 전용)로 집계·필터·정렬·조인한다. files에 파일마다 별칭(alias)을 지정하고, SQL에서는 파일 경로 대신 별칭만 테이블 이름으로 쓴다. 열 이름은 describe_data로 먼저 확인한다.",
  riskLevel: "safe",
  inputSchema: z.object({
    files: z
      .array(
        z.object({
          alias: z
            .string()
            .regex(TABLE_ALIAS_PATTERN, "별칭은 영문으로 시작하고 영문·숫자·밑줄만 사용합니다.")
            .describe("SQL에서 쓸 테이블 이름. 예: sales"),
          path: z.string().min(1).describe("데이터 파일 경로(작업 폴더 기준)"),
        }),
      )
      .min(1)
      .max(5)
      .describe("불러올 파일 목록 (최대 5개)"),
    sql: z
      .string()
      .min(1)
      .max(10_000)
      .describe('실행할 SELECT 문. 예: SELECT "지역", sum("매출액") AS 합계 FROM sales GROUP BY 1 ORDER BY 2 DESC'),
  }),
  async execute({ files, sql }, context) {
    const maxBytes = context.config.data.maxFileSizeMb * 1024 * 1024;
    const maxRows = context.config.data.maxRows;

    // 별칭 중복 검사
    const aliases = files.map((f) => f.alias.toLowerCase());
    if (new Set(aliases).size !== aliases.length) {
      throw new ToolError("INVALID_ARGUMENTS", "files의 alias가 중복되었습니다. 파일마다 다른 별칭을 지정하세요.");
    }

    return withSession(context, async (session) => {
      for (const file of files) {
        const absolute = resolveToolPath(context.workspace, file.path);
        await session.loadTable(file.alias, absolute, maxBytes);
      }
      // 여기부터 모델 SQL은 파일 시스템에 접근할 수 없다.
      await session.lockDown();
      const result = await session.query(sql, maxRows);

      if (result.rows.length === 0) return "결과가 0행입니다. 조건(WHERE)이나 열 이름을 확인하세요.";
      const footer = result.truncated
        ? `\n※ 결과가 많아 앞 ${maxRows}행만 표시했습니다. 집계(GROUP BY)나 LIMIT으로 결과를 줄이세요.`
        : "";
      return `결과 ${result.rows.length}행\n${rowsToMarkdown(result.columns, result.rows)}${footer}`;
    });
  },
});
