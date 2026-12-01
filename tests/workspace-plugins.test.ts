/**
 * 작업 폴더 선택(경로 제한) + 플러그인(doc-compare, xlsx-export, chart-image) 테스트
 * =============================================================================
 * - 작업 폴더 좁히기: 하위 폴더만 보이고, 밖·없는 폴더는 거부
 * - WorkspaceService: 폴더 목록·새 폴더·경로 탈출 거부·감사 로그
 * - 플러그인: 실제 저장소의 플러그인을 임시 폴더로 복사해 승인 → ToolService로 실행
 *   (선택한 작업 폴더가 플러그인의 LAA_WORKSPACE가 되는지, 폴더 밖 경로가 거부되는지 확인)
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "@/server/agent/prompts";
import { CitationRegistry } from "@/server/agent/citation-registry";
import { AppDatabase } from "@/server/db/database";
import { AuditRepository } from "@/server/repositories/audit-repository";
import { InMemoryConfigRepository } from "@/server/repositories/config-repository";
import { SettingsRepository } from "@/server/repositories/settings-repository";
import { ConfigService } from "@/server/services/config-service";
import { PluginService } from "@/server/services/plugin-service";
import { ToolService, type ToolRunScope } from "@/server/services/tool-service";
import { WorkspaceService } from "@/server/services/workspace-service";
import { narrowWorkspace, normalizeWorkDir } from "@/server/workspace";
import { runRequestSchema } from "@/shared/schemas/agent";
import { folderNameSchema } from "@/shared/schemas/workspace";
import { createTestServices, tempDir } from "./helpers";

/** 작업 폴더·플러그인 폴더를 임시로 만들고 서비스를 연결한다. */
function setup(pluginIds: string[] = []) {
  const workspace = tempDir("laa-ws-");
  const pluginsDir = tempDir("laa-plugins-");
  for (const id of pluginIds) fs.cpSync(path.resolve("plugins", id), path.join(pluginsDir, id), { recursive: true });
  const config = new ConfigService(new InMemoryConfigRepository({ paths: { workspaceDir: workspace }, plugins: { dir: pluginsDir } }));
  const database = new AppDatabase(":memory:");
  const audit = new AuditRepository(database);
  const plugins = new PluginService(config, new SettingsRepository(database), audit);
  const { admin, documentService, searchService } = createTestServices();
  const tools = new ToolService(config, { search: searchService, documents: documentService }, plugins);
  const workspaceService = new WorkspaceService(config, audit);
  plugins.scan();
  for (const id of pluginIds) plugins.setEnabled(admin, id, true);
  return { workspace, tools, plugins, admin, audit, workspaceService };
}

/** 승인 함수가 있는 웹 실행 범위 */
function scope(admin: ToolRunScope["user"], workDir: string | null = null): ToolRunScope {
  return {
    signal: new AbortController().signal,
    channel: "web",
    user: admin,
    collectionIds: null,
    citations: new CitationRegistry(),
    workDir,
    requestApproval: async () => "approve",
  };
}

describe("작업 폴더 선택 (경로 제한)", () => {
  it("normalizeWorkDir: 구분자·앞뒤 슬래시·'.'을 정리한다", () => {
    expect(normalizeWorkDir(undefined)).toBe("");
    expect(normalizeWorkDir(" / ")).toBe("");
    expect(normalizeWorkDir("\\보고서\\2026\\")).toBe("보고서/2026");
    expect(normalizeWorkDir("./a//b/.")).toBe("a/b");
  });

  it("narrowWorkspace: 하위 폴더로 좁히고, 밖이거나 없는 폴더는 거부한다", () => {
    const root = tempDir("laa-narrow-");
    fs.mkdirSync(path.join(root, "보고서", "2026"), { recursive: true });
    fs.writeFileSync(path.join(root, "파일.txt"), "x");
    const base = { root, sharedRoot: null, sharedWritable: true };

    expect(narrowWorkspace(base, "")).toBe(base);
    expect(narrowWorkspace(base, "보고서/2026").root).toBe(path.join(root, "보고서", "2026"));
    expect(() => narrowWorkspace(base, "../")).toThrow("작업 폴더 밖");
    expect(() => narrowWorkspace(base, "없는폴더")).toThrow("선택한 작업 폴더가 없습니다");
    expect(() => narrowWorkspace(base, "파일.txt")).toThrow("선택한 작업 폴더가 없습니다");
  });

  it("실행 요청 DTO에 workDir을 받을 수 있고, 시스템 프롬프트에 기준 폴더가 들어간다", () => {
    const parsed = runRequestSchema.parse({ messages: [{ role: "user", content: "안녕" }], workDir: "보고서/2026" });
    expect(parsed.workDir).toBe("보고서/2026");
    expect(buildSystemPrompt("general", new Date(), "보고서/2026")).toContain("작업 폴더: 보고서/2026");
    expect(buildSystemPrompt("general", new Date())).not.toContain("작업 폴더: ");
  });

  it("Tool은 선택한 폴더 안만 본다 (list_files)", async () => {
    const { workspace, tools, admin } = setup();
    fs.mkdirSync(path.join(workspace, "팀A"));
    fs.writeFileSync(path.join(workspace, "팀A", "a.txt"), "A");
    fs.writeFileSync(path.join(workspace, "루트.txt"), "R");

    const all = await tools.execute(tools.getToolsForMode("general"), "list_files", { path: "." }, scope(admin));
    expect(all.output).toContain("루트.txt");

    const narrowed = await tools.execute(tools.getToolsForMode("general"), "list_files", { path: "." }, scope(admin, "팀A"));
    expect(narrowed.ok).toBe(true);
    expect(narrowed.output).toContain("a.txt");
    expect(narrowed.output).not.toContain("루트.txt");

    const escaped = await tools.execute(tools.getToolsForMode("general"), "read_file", { path: "../루트.txt" }, scope(admin, "팀A"));
    expect(escaped.ok).toBe(false);
  });
});

describe("WorkspaceService (폴더 탐색·새 폴더)", () => {
  it("하위 폴더 목록·파일 수·상위 폴더를 돌려주고 숨김 폴더는 뺀다", () => {
    const { workspace, workspaceService, admin } = setup();
    fs.mkdirSync(path.join(workspace, "나"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "가", "하위"), { recursive: true });
    fs.mkdirSync(path.join(workspace, ".git"));
    fs.writeFileSync(path.join(workspace, "a.csv"), "x");

    const root = workspaceService.listFolders(admin, "");
    expect(root.rootDir).toBe(workspace);
    expect(root.parent).toBeNull();
    expect(root.folders.map((f) => f.name)).toEqual(["가", "나"]);
    expect(root.fileCount).toBe(1);

    const child = workspaceService.listFolders(admin, "가");
    expect(child.parent).toBe("");
    expect(child.folders).toEqual([{ name: "하위", path: "가/하위" }]);
    expect(workspaceService.listFolders(admin, "가/하위").parent).toBe("가");
  });

  it("작업 폴더 밖·없는 폴더는 거부한다", () => {
    const { workspaceService, admin } = setup();
    expect(() => workspaceService.listFolders(admin, "../")).toThrow("작업 폴더 밖");
    expect(() => workspaceService.listFolders(admin, "없음")).toThrow("폴더가 없습니다");
  });

  it("새 폴더를 만들고 감사 로그에 남기며, 같은 이름은 거부한다", () => {
    const { workspace, workspaceService, admin, audit } = setup();
    const folder = workspaceService.createFolder(admin, { parent: "", name: "결과" });
    expect(folder).toEqual({ name: "결과", path: "결과" });
    expect(fs.statSync(path.join(workspace, "결과")).isDirectory()).toBe(true);
    expect(() => workspaceService.createFolder(admin, { parent: "", name: "결과" })).toThrow("이미 같은 이름");
    expect(workspaceService.createFolder(admin, { parent: "결과", name: "2026" }).path).toBe("결과/2026");
    expect(audit.list({ limit: 10 }).some((a) => a.action === "workspace.mkdir" && a.target === "결과/2026")).toBe(true);
  });

  it("폴더 이름 검증: 경로 구분자·예약 이름·'..'을 거부한다", () => {
    expect(folderNameSchema.safeParse("보고서").success).toBe(true);
    for (const bad of ["", "a/b", "a\\b", "..", "CON", "nul.txt", "끝.", "a:b"]) {
      expect(folderNameSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe("플러그인: doc-compare / xlsx-export / chart-image", () => {
  const ids = ["doc-compare", "xlsx-export", "chart-image"];

  it("플러그인마다 복사해 둔 공용 도우미 파일이 서로 같다 (한쪽만 고치는 실수 방지)", () => {
    const read = (file: string) => fs.readFileSync(path.resolve("plugins", file), "utf8");
    expect(read("xlsx-export/lib/plugin-io.mjs")).toBe(read("doc-compare/lib/plugin-io.mjs"));
    expect(read("chart-image/lib/plugin-io.mjs")).toBe(read("doc-compare/lib/plugin-io.mjs"));
    expect(read("chart-image/lib/table.mjs")).toBe(read("xlsx-export/lib/table.mjs"));
  });

  it("세 플러그인이 형식 검사를 통과하고 승인 후 Tool로 등록된다", () => {
    const { plugins, tools } = setup(ids);
    expect(plugins.list().map((p) => [p.id, p.status])).toEqual(expect.arrayContaining(ids.map((id) => [id, "enabled"])));
    const general = tools.getToolsForMode("general").map((t) => t.name);
    expect(general).toEqual(expect.arrayContaining(["compare_documents", "export_to_excel", "render_chart"]));
    // 파일을 만드는 플러그인은 IDE·MCP 경로에서 숨겨진다(승인 필요)
    const ide = tools.getToolsForMode("data", "ide").map((t) => t.name);
    expect(ide).not.toContain("export_to_excel");
    expect(ide).not.toContain("render_chart");
  });

  it("compare_documents: 선택한 작업 폴더 기준으로 문단·단어 차이를 보고하고 폴더 밖은 거부한다", async () => {
    const { workspace, tools, admin } = setup(ids);
    fs.mkdirSync(path.join(workspace, "계약"));
    fs.writeFileSync(path.join(workspace, "계약", "v1.txt"), "제1조 목적\n계약 금액은 1,000만원으로 한다.\n");
    fs.writeFileSync(path.join(workspace, "계약", "v2.txt"), "제1조 목적\n계약 금액은 1,200만원으로 한다.\n제2조 지급\n");
    fs.writeFileSync(path.join(workspace, "밖.txt"), "x");

    const result = await tools.execute(
      tools.getToolsForMode("docs"),
      "compare_documents",
      { original: "v1.txt", revised: "v2.txt" },
      scope(admin, "계약"),
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain("수정 1, 추가 1, 삭제 0");
    expect(result.output).toContain("[-1,000만원으로-]{+1,200만원으로+}");

    const outside = await tools.execute(tools.getToolsForMode("docs"), "compare_documents", { original: "../밖.txt", revised: "v2.txt" }, scope(admin, "계약"));
    expect(outside.ok).toBe(false);
    expect(outside.output).toContain("작업 폴더 밖");
  }, 30_000);

  it("export_to_excel: 서식이 들어간 xlsx를 만들고, 같은 이름이면 새 이름으로 저장한다", async () => {
    const { workspace, tools, admin } = setup(ids);
    fs.writeFileSync(path.join(workspace, "sales.csv"), '지역,매출,코드\n서울,"1,200",001\n부산,800.5,002\n');
    const run = () =>
      tools.execute(
        tools.getToolsForMode("data"),
        "export_to_excel",
        { outputPath: "결과/매출.xlsx", sourcePath: "sales.csv", title: "지역별 매출", totalRow: true },
        scope(admin),
      );

    const first = await run();
    expect(first.ok, first.output).toBe(true);
    expect(first.output).toContain("결과/매출.xlsx");

    const ExcelJS = (await import("exceljs")).default;
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(path.join(workspace, "결과", "매출.xlsx"));
    const sheet = workbook.worksheets[0]!;
    expect(sheet.getCell("A1").value).toBe("지역별 매출");
    expect(sheet.getCell("B4").value).toBe(1200);
    expect(sheet.getCell("B5").numFmt).toBe("#,##0.00");
    expect(sheet.getCell("C4").value).toBe("001"); // 앞자리 0 코드값은 문자 그대로
    expect(sheet.getCell("B6").value).toEqual({ formula: "SUM(B4:B5)" });

    const second = await run();
    expect(second.output).toContain("결과/매출 (2).xlsx");
  }, 30_000);

  it("render_chart: PNG·SVG를 만들고 잘못된 데이터는 이유를 알려 준다", async () => {
    const { workspace, tools, admin } = setup(ids);
    const png = await tools.execute(
      tools.getToolsForMode("data"),
      "render_chart",
      { outputPath: "차트/매출.png", title: "지역별 매출", labels: ["서울", "부산"], values: [10, 20] },
      scope(admin),
    );
    expect(png.ok, png.output).toBe(true);
    const bytes = fs.readFileSync(path.join(workspace, "차트", "매출.png"));
    expect(bytes.subarray(1, 4).toString("latin1")).toBe("PNG");

    const svg = await tools.execute(
      tools.getToolsForMode("data"),
      "render_chart",
      {
        outputPath: "차트/추이.svg",
        chartType: "line",
        labels: ["1월", "2월", "3월"],
        seriesJson: JSON.stringify([
          { name: "본사", values: [1, 2, 3] },
          { name: "지사", values: [2, null, 4] },
        ]),
      },
      scope(admin),
    );
    expect(svg.ok, svg.output).toBe(true);
    const text = fs.readFileSync(path.join(workspace, "차트", "추이.svg"), "utf8");
    expect(text.startsWith("<svg")).toBe(true);
    expect(text).toContain("본사");

    const mismatch = await tools.execute(
      tools.getToolsForMode("data"),
      "render_chart",
      { outputPath: "차트/x.png", labels: ["a", "b"], values: [1] },
      scope(admin),
    );
    expect(mismatch.ok).toBe(false);
    expect(mismatch.output).toContain("개수");
  }, 30_000);
});
