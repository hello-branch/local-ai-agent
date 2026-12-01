/**
 * Tool 테스트 – 계산기, 경로 보안, 파일 Tool, 데이터 Tool(DuckDB)
 * =============================================================================
 * 실제 작업 폴더(data/workspace/samples)의 예제 파일을 사용한다.
 */
import { describe, expect, it } from "vitest";
import { truncateOutput } from "@/server/services/tool-service";
import { evaluateExpression } from "@/server/tools/builtin/expression-parser";
import { resolveWorkspacePath } from "@/server/tools/path-guard";
import { createTestServices } from "./helpers";

const { configService, toolService } = createTestServices();
const signal = () => new AbortController().signal;

/** 업무 모드의 Tool로 실행 */
const run = (mode: "general" | "code" | "data", name: string, args: unknown) =>
  toolService.execute(toolService.getToolsForMode(mode), name, JSON.stringify(args), signal());

describe("계산기 파서", () => {
  it("우선순위·괄호·거듭제곱·함수를 처리한다", () => {
    expect(evaluateExpression("1 + 2 * 3")).toBe(7);
    expect(evaluateExpression("(1 + 2) * 3")).toBe(9);
    expect(evaluateExpression("2 ^ 3 ^ 2")).toBe(512); // 오른쪽 결합
    expect(evaluateExpression("-3 + 5")).toBe(2);
    expect(evaluateExpression("sqrt(16) + max(1, 7, 3)")).toBe(11);
    expect(evaluateExpression("round(3.14159, 2)")).toBe(3.14);
    expect(evaluateExpression("1,250,000 * 3.3 / 100")).toBeCloseTo(41250);
    expect(evaluateExpression("10 × 3 ÷ 2")).toBe(15);
  });

  it("허용되지 않은 문자·0 나누기는 오류", () => {
    expect(() => evaluateExpression("process.exit()")).toThrow();
    expect(() => evaluateExpression("1 / 0")).toThrow("0으로");
    expect(() => evaluateExpression("(1 + 2")).toThrow("괄호");
  });
});

describe("작업 폴더 경로 보안", () => {
  const root = configService.getPaths().workspaceDir;

  it("작업 폴더 안의 상대 경로는 허용", () => {
    expect(resolveWorkspacePath(root, "samples/sales.csv")).toContain("sales.csv");
    // 앞의 슬래시는 작업 폴더 기준으로 해석
    expect(resolveWorkspacePath(root, "/samples/sales.csv")).toContain("samples");
  });

  it("상위 폴더 이동·다른 드라이브 경로는 거부", () => {
    expect(() => resolveWorkspacePath(root, "../../package.json")).toThrow("작업 폴더 밖");
    expect(() => resolveWorkspacePath(root, "samples/../../config/agent.config.jsonc")).toThrow("작업 폴더 밖");
    if (process.platform === "win32") {
      expect(() => resolveWorkspacePath(root, "C:\\Windows\\System32\\drivers\\etc\\hosts")).toThrow();
    }
  });
});

describe("ToolService 공통 처리", () => {
  it("업무 모드에 없는 Tool은 실행하지 않는다", async () => {
    const result = await run("general", "query_data", { files: [], sql: "SELECT 1" });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.code).toBe("TOOL_DISABLED");
  });

  it("인자 JSON 오류와 스키마 오류를 모델에게 알려 준다", async () => {
    const bad = await toolService.execute(toolService.getToolsForMode("general"), "calculator", "{not json", signal());
    expect(!bad.ok && bad.code).toBe("INVALID_JSON");
    const invalid = await run("general", "calculator", { expression: 123 });
    expect(!invalid.ok && invalid.code).toBe("INVALID_ARGUMENTS");
  });

  it("긴 결과는 잘라서 안내 문구를 붙인다", () => {
    const text = truncateOutput("가".repeat(100), 10);
    expect(text.startsWith("가".repeat(10))).toBe(true);
    expect(text).toContain("10자까지만");
  });

  it("설정에서 끈 Tool은 목록에서 빠진다", () => {
    const { toolService: service } = createTestServices({ config: { tools: { enabled: { calculator: false } } } });
    expect(service.getToolsForMode("general").map((t) => t.name)).not.toContain("calculator");
  });

  it("Tool 정의는 JSON Schema로 변환되고 기본값 필드는 선택 항목이다", () => {
    const definitions = toolService.toDefinitions(toolService.getToolsForMode("code"));
    const listFiles = definitions.find((d) => d.function.name === "list_files")!;
    const params = listFiles.function.parameters as { required?: string[]; properties: Record<string, unknown> };
    expect(params.properties).toHaveProperty("path");
    expect(params.required ?? []).not.toContain("path");
    expect(params).not.toHaveProperty("$schema");
  });
});

describe("파일 Tool", () => {
  it("list_files / read_file / search_code", async () => {
    const list = await run("code", "list_files", { path: "samples" });
    expect(list.ok && list.output).toContain("sales.csv");

    const read = await run("code", "read_file", { path: "samples/order.ts", startLine: 1, endLine: 5 });
    expect(read.ok && read.output).toContain("1│");

    const search = await run("code", "search_code", { query: "calculateTotal", glob: "*.ts" });
    expect(search.ok && search.output).toContain("samples/order.ts:");

    const outside = await run("code", "read_file", { path: "../package.json" });
    expect(!outside.ok && outside.code).toBe("PATH_OUTSIDE_WORKSPACE");
  });
});

describe("데이터 Tool (DuckDB)", () => {
  it("describe_data는 열·행 수·샘플을 보여 준다", async () => {
    const result = await run("data", "describe_data", { path: "samples/sales.csv" });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("전체 행 수: 12");
    expect(result.output).toContain("매출액");
  });

  it("query_data는 SELECT 집계를 실행한다", async () => {
    const result = await run("data", "query_data", {
      files: [{ alias: "sales", path: "samples/sales.csv" }],
      sql: 'SELECT "지역", sum("매출액") AS 합계 FROM sales GROUP BY 1 ORDER BY 2 DESC;',
    });
    expect(result.ok).toBe(true);
    // 서울: 4,500,000 + 960,000 + 2,100,000 + 6,000,000 = 13,560,000
    expect(result.output).toContain("서울");
    expect(result.output).toContain("13560000");
  });

  it("SELECT 이외의 문장·여러 문장·파일 직접 접근은 차단한다", async () => {
    const files = [{ alias: "sales", path: "samples/sales.csv" }];
    const copy = await run("data", "query_data", { files, sql: "COPY sales TO 'out.csv'" });
    expect(copy.ok).toBe(false);

    const multi = await run("data", "query_data", { files, sql: "SELECT 1; SELECT 2" });
    expect(!multi.ok && multi.output).toContain("1개");

    // 외부 파일 접근 차단 (lockDown 이후)
    const external = await run("data", "query_data", {
      files,
      sql: "SELECT * FROM read_csv_auto('config/agent.config.jsonc')",
    });
    expect(external.ok).toBe(false);

    const unlock = await run("data", "query_data", { files, sql: "SET enable_external_access = true" });
    expect(unlock.ok).toBe(false);
  });
});
