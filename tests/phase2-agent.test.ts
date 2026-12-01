/**
 * Phase 2 Agent 기능 테스트
 * =============================================================================
 *   - 문서 모드: 검색 → 인용 번호 → 답변 인용 검증(없는 번호 경고)
 *   - 승인: propose_patch 승인/거부, write_file, 백업, 승인 대기 중 시계 정지
 *   - 쉘: 정책 판정(연산자·거부 규칙·구체성·기본값), 자동 실행, 세션 허용
 *   - ApprovalService: 시간 초과·중지
 *   - IDE 경로: 승인 필요 Tool 제외
 *   - MCP: initialize / tools/list / tools/call / 알림
 *   - 게이트웨이 가상 Agent 모델(agent/docs)
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellPolicySchema } from "@/shared/schemas/shell";
import type { AgentEvent } from "@/shared/types/agent-events";
import { McpService } from "@/server/mcp/mcp-service";
import { ApprovalService } from "@/server/services/approval-service";
import { GatewayService } from "@/server/services/gateway-service";
import { parseCommand } from "@/server/tools/shell/command-parser";
import { evaluateShellCommand } from "@/server/tools/shell/shell-policy-engine";
import { collect, createTestServices, finished, tempDir, testModel, toolCall } from "./helpers";

const ask = (content: string, mode: "general" | "docs" | "code" | "data", sessionId?: string) => ({
  messages: [{ role: "user" as const, content }],
  mode,
  ...(sessionId ? { sessionId } : {}),
});

/** 작업 폴더를 임시 폴더로 바꾼 서비스 */
function servicesWithWorkspace(extra: Parameters<typeof createTestServices>[0] = {}) {
  const workspace = tempDir("laa-ws-");
  const services = createTestServices({
    ...extra,
    config: { paths: { workspaceDir: workspace }, ...(extra.config ?? {}) },
  });
  return { ...services, workspace };
}

describe("문서 모드 + 인용", () => {
  it("검색 결과 번호로 인용하고, 없는 번호는 경고한다", async () => {
    const services = createTestServices({
      steps: [
        () => ({ toolCalls: [toolCall("search_documents", { query: "연차 이월" })] }),
        (req) => {
          const result = req.messages.find((m) => m.role === "tool")?.content ?? "";
          expect(result).toContain("[1] 휴가.md");
          return { content: "미사용 연차는 이월되지 않습니다 [1]. 다만 예외가 있습니다 [7]." };
        },
      ],
    });
    const { id } = services.documentService.createCollection(services.admin, { name: "인사", description: "", shared: false });
    await services.documentService.upload(services.admin, id, "휴가.md", Buffer.from("미사용 연차는 다음 해로 이월되지 않는다."));
    await services.documentService.waitForIdle();

    const events = await collect(services.agent.run(ask("연차 이월 되나요?", "docs"), new AbortController().signal));
    const end = finished(events);
    expect(end.stopReason).toBe("completed");
    expect(end.citations.map((c) => c.n)).toEqual([1]);
    expect(end.citations[0]).toMatchObject({ documentName: "휴가.md", collectionName: "인사", pageFrom: 1 });
    expect(events.some((e) => e.type === "warning" && e.message.includes("[7]"))).toBe(true);
  });
});

describe("승인이 필요한 쓰기 Tool", () => {
  const patchSteps = [
    () => ({
      toolCalls: [
        toolCall("propose_patch", {
          path: "app.ts",
          edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }],
          reason: "값 수정",
        }),
      ],
    }),
    () => ({ content: "처리했습니다." }),
  ];

  it("승인하면 수정·백업하고, 승인 대기 시간은 실행 시간에서 빠진다", async () => {
    const services = servicesWithWorkspace({ steps: patchSteps });
    fs.writeFileSync(path.join(services.workspace, "app.ts"), "const a = 1;\nconst b = 3;\n");

    const events = await collect(services.agent.run(ask("a를 2로", "code"), new AbortController().signal), (event) => {
      if (event.type === "approval_required") {
        expect(event.request.kind).toBe("diff");
        expect(event.request.detail).toContain("-const a = 1;");
        expect(event.request.detail).toContain("+const a = 2;");
        // 사용자가 읽는 시간
        setTimeout(() => services.approvalService.resolve(event.request.approvalId, "approve"), 300);
      }
    });
    const end = finished(events);
    expect(end.stopReason).toBe("completed");
    expect(fs.readFileSync(path.join(services.workspace, "app.ts"), "utf8")).toBe("const a = 2;\nconst b = 3;\n");
    expect(fs.readdirSync(services.configService.getPaths().backupsDir)).toHaveLength(1);
    expect(events.some((e) => e.type === "approval_resolved" && e.decision === "approve")).toBe(true);
    // 300ms 대기는 실행 시간에 포함되지 않는다.
    expect(end.stats.elapsedMs).toBeLessThan(300);
  });

  it("거부하면 파일을 바꾸지 않고 모델에게 거부를 알린다", async () => {
    const services = servicesWithWorkspace({ steps: patchSteps });
    fs.writeFileSync(path.join(services.workspace, "app.ts"), "const a = 1;\n");
    const events = await collect(services.agent.run(ask("수정", "code"), new AbortController().signal), (event) => {
      if (event.type === "approval_required") services.approvalService.resolve(event.request.approvalId, "deny");
    });
    expect(fs.readFileSync(path.join(services.workspace, "app.ts"), "utf8")).toBe("const a = 1;\n");
    const result = events.find((e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result");
    expect(result?.output).toContain("USER_DENIED");
  });

  it("oldText가 여러 번 나오면 승인 요청 전에 오류로 돌려보낸다", async () => {
    const services = servicesWithWorkspace({
      steps: [
        () => ({ toolCalls: [toolCall("propose_patch", { path: "x.txt", edits: [{ oldText: "a", newText: "b" }] })] }),
        () => ({ content: "끝" }),
      ],
    });
    fs.writeFileSync(path.join(services.workspace, "x.txt"), "a a");
    const events = await collect(services.agent.run(ask("수정", "code"), new AbortController().signal));
    expect(events.some((e) => e.type === "approval_required")).toBe(false);
    const result = events.find((e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result");
    expect(result?.output).toContain("2번 나옵니다");
  });

  it("write_file은 새 파일을 만들고, 기존 파일은 overwrite 없이 거부한다", async () => {
    const services = servicesWithWorkspace({
      steps: [
        () => ({ toolCalls: [toolCall("write_file", { path: "out/report.md", content: "# 보고서" })] }),
        () => ({ toolCalls: [toolCall("write_file", { path: "out/report.md", content: "덮어쓰기" }, "w2")] }),
        () => ({ content: "끝" }),
      ],
    });
    const events = await collect(services.agent.run(ask("저장", "data"), new AbortController().signal), (event) => {
      if (event.type === "approval_required") services.approvalService.resolve(event.request.approvalId, "approve");
    });
    expect(fs.readFileSync(path.join(services.workspace, "out/report.md"), "utf8")).toBe("# 보고서");
    const results = events.filter((e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result");
    expect(results[1]?.output).toContain("overwrite=true");
  });

  it("IDE 경로에서는 승인 필요 Tool이 제외된다", () => {
    const { toolService } = createTestServices({ config: { shell: { mode: "enabled" } } });
    const names = toolService.getToolsForMode("code", "ide").map((t) => t.name);
    expect(names).not.toContain("propose_patch");
    expect(names).not.toContain("run_shell");
    expect(toolService.getToolsForMode("code", "web").map((t) => t.name)).toContain("run_shell");
  });
});

describe("쉘 정책", () => {
  const policy = shellPolicySchema.parse({ mode: "enabled" });
  const root = tempDir("laa-shell-");
  const evaluate = (command: string, cwd = ".", channel: "web" | "ide" = "web") =>
    evaluateShellCommand({ policy, command, cwd, workspace: root, channel, role: "admin" });

  it("명령 해석: 따옴표·연산자", () => {
    expect(parseCommand('git commit -m "첫 커밋 메시지"').argv).toEqual(["git", "commit", "-m", "첫 커밋 메시지"]);
    expect(parseCommand("git status && del *").operators).toEqual(["&"]);
    expect(parseCommand("echo $(whoami)").operators).toContain("$(");
  });

  it("판정 순서: 꺼짐·채널·연산자·작업 폴더·거부 규칙·구체적 규칙·기본값", () => {
    expect(evaluateShellCommand({ policy: shellPolicySchema.parse({}), command: "git status", cwd: ".", workspace: root, channel: "web", role: "admin" }).action).toBe("deny");
    expect(evaluate("git status", ".", "ide").action).toBe("deny");
    expect(evaluate("git status | findstr x").reason).toContain("연산자");
    expect(evaluate("git status", "..").reason).toContain("작업 폴더 밖");
    expect(evaluate("del /s *.*").action).toBe("deny");
    expect(evaluate("C:\\Windows\\System32\\shutdown.exe /s").action).toBe("deny");
    expect(evaluate("git push origin main").action).toBe("deny");
    expect(evaluate("GIT STATUS --short")).toMatchObject({ action: "auto", ruleId: "git-read" });
    expect(evaluate("npm test -- --run")).toMatchObject({ action: "ask", ruleId: "npm-test" });
    expect(evaluate("node --version")).toMatchObject({ action: "auto", ruleId: "node-version" });
    // exact 규칙은 인자가 더 있으면 일치하지 않는다 → 기본값
    expect(evaluate("node --version extra")).toMatchObject({ action: "ask", ruleId: null });
    expect(evaluate("python tools/run.py --fast")).toMatchObject({ action: "ask", ruleId: "python-script" });
  });

  it("자동 실행 규칙은 승인 없이 실행하고, 세션 허용 후에는 다시 묻지 않는다", async () => {
    const sessionId = crypto.randomUUID();
    const services = servicesWithWorkspace({
      config: {
        shell: {
          mode: "enabled",
          rules: [
            { id: "node-v", pattern: "node --version", match: "exact", action: "auto" },
            { id: "node-e", pattern: "node -e", match: "prefix", action: "ask" },
          ],
        },
      },
      steps: [
        (req) => {
          const toolCount = req.messages.filter((m) => m.role === "tool").length;
          if (toolCount === 0) return { toolCalls: [toolCall("run_shell", { command: "node --version" }, "s1")] };
          if (toolCount === 1) return { toolCalls: [toolCall("run_shell", { command: 'node -e "console.log(1+1)"' }, "s2")] };
          return { content: "끝" };
        },
      ],
    });
    let approvals = 0;
    const onEvent = (event: AgentEvent) => {
      if (event.type === "approval_required") {
        approvals += 1;
        services.approvalService.resolve(event.request.approvalId, "approve_session");
      }
    };
    const first = await collect(services.agent.run(ask("버전", "code", sessionId), new AbortController().signal), onEvent);
    const results = first.filter((e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result");
    expect(results[0]?.output).toMatch(/종료 코드 0\nv\d+/);
    expect(results[1]?.output).toContain("2");
    expect(approvals).toBe(1);

    // 같은 세션에서 같은 명령 → 승인 없이 실행
    (services.provider as unknown as { index: number }).index = 0;
    await collect(services.agent.run(ask("다시", "code", sessionId), new AbortController().signal), onEvent);
    expect(approvals).toBe(1);
  });
});

describe("ApprovalService", () => {
  it("시간 초과·중지 시 거부로 끝난다", async () => {
    const service = new ApprovalService();
    const view = { toolName: "t", title: "t", kind: "text" as const, detail: "", reason: null, ruleId: null, allowSessionScope: false };
    const timeout = await service.request(view, {
      sessionId: null,
      grantKey: null,
      timeoutSec: 0.05,
      signal: new AbortController().signal,
      onRequest: () => undefined,
    });
    expect(timeout).toBe("timeout");

    const controller = new AbortController();
    const pending = service.request(view, { sessionId: null, grantKey: null, timeoutSec: 10, signal: controller.signal, onRequest: () => undefined });
    controller.abort();
    expect(await pending).toBe("deny");
    expect(service.pendingCount).toBe(0);
    expect(() => service.resolve(crypto.randomUUID(), "approve")).toThrow("찾을 수 없습니다");
  });
});

describe("MCP 서버", () => {
  it("initialize → tools/list → tools/call", async () => {
    const services = createTestServices();
    const { id } = services.documentService.createCollection(services.admin, { name: "매뉴얼", description: "", shared: false });
    await services.documentService.upload(services.admin, id, "설치.md", Buffer.from("설치 프로그램을 관리자 권한으로 실행한다."));
    await services.documentService.waitForIdle();
    const mcp = new McpService(services.configService, services.toolService);
    const signal = new AbortController().signal;

    const [init] = await mcp.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, signal);
    expect(init).toMatchObject({ id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });

    expect(await mcp.handle({ jsonrpc: "2.0", method: "notifications/initialized" }, signal)).toHaveLength(0);

    const [list] = await mcp.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }, signal);
    const tools = (list as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(tools).toEqual(["list_collections", "search_documents", "get_document_section", "describe_data", "query_data"]);

    const [call] = await mcp.handle(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_documents", arguments: { query: "설치 권한" } } },
      signal,
    );
    const result = (call as { result: { content: { text: string }[]; isError: boolean } }).result;
    expect(result.isError).toBe(false);
    expect(result.content[0]?.text).toContain("설치.md");

    const [unknown] = await mcp.handle({ jsonrpc: "2.0", id: 4, method: "resources/list" }, signal);
    expect(unknown).toMatchObject({ error: { code: -32601 } });
  });
});

describe("게이트웨이 가상 Agent 모델", () => {
  it("agent/docs는 서버 Agent를 실행하고 출처를 붙여 돌려준다", async () => {
    const services = createTestServices({
      steps: [
        () => ({ toolCalls: [toolCall("search_documents", { query: "재택" })] }),
        () => ({ content: "재택근무는 주 2회입니다 [1]." }),
      ],
    });
    const { id } = services.documentService.createCollection(services.admin, { name: "복무", description: "", shared: false });
    await services.documentService.upload(services.admin, id, "재택.md", Buffer.from("재택근무는 주 2회까지 가능하다."));
    await services.documentService.waitForIdle();

    const model = testModel();
    const gateway = new GatewayService(
      services.configService,
      { ensureReady: async () => model, getActiveModel: () => model },
      services.provider,
      services.queue,
      services.agent,
    );
    expect(gateway.listModels().data.map((m) => m.id)).toContain("agent/docs");

    const result = await gateway.chatCompletions(
      { model: "agent/docs", stream: false, messages: [{ role: "user", content: "재택 몇 회?" }] },
      new AbortController().signal,
    );
    const body = JSON.parse(result.body as string) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toContain("재택근무는 주 2회입니다 [1].");
    expect(body.choices[0]?.message.content).toContain("[1] 재택.md (복무) 1쪽");
  });
});
