/**
 * 코드 리뷰 수정 사항 테스트 (Agent·Tool 영역)
 * =============================================================================
 *   - 사용자별 동시 실행 수: 검사 직후 자리를 동기적으로 예약 (TOCTOU 방지)
 *   - 반복 감지: A,B,A,B… 처럼 번갈아 반복하는 호출도 감지
 *   - search_code 정규식 ReDoS: 별도 스레드에서 검사하고 시간 초과 시 강제 종료
 *   - DuckDB 세션: 닫은 뒤 중단 신호가 와도 오류 없음
 *   - 쉘 정책: 위험한 git 옵션 거부, PowerShell 방식의 $·백틱 거부
 *   - 이벤트 채널: 소비자가 그만두면 이후 이벤트를 버림
 *   - search_documents: 임베딩 서버 기동 시간을 감안한 타임아웃
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AsyncEventChannel } from "@/server/agent/event-channel";
import { LoopDetector } from "@/server/agent/loop-detector";
import { FileConfigRepository } from "@/server/repositories/config-repository";
import { AgentService } from "@/server/services/agent-service";
import { DuckDbSession } from "@/server/tools/data/duckdb-session";
import { searchDocumentsTool } from "@/server/tools/docs/doc-tools";
import { evaluateShellCommand } from "@/server/tools/shell/shell-policy-engine";
import { SYSTEM_ADMIN } from "@/server/workspace";
import { shellPolicySchema, type ShellPolicy } from "@/shared/schemas/shell";
import { collect, createTestServices, finished, tempDir, testModel } from "./helpers";

const ask = (content: string) => ({ messages: [{ role: "user" as const, content }], mode: "general" as const });

describe("동시 실행 수 예약 (TOCTOU)", () => {
  it("같은 사용자의 동시 요청은 하나만 시작하고, 끝나면 자리를 돌려준다", async () => {
    const services = createTestServices({ config: { mode: "multi", users: { maxConcurrentRunsPerUser: 1 } } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = testModel();
    // 모델 준비(ensureReady)가 오래 걸리는 상황: 예전에는 이 await 동안 두 요청이 모두 검사를 통과했다.
    const agent = new AgentService(
      services.configService,
      {
        ensureReady: async () => {
          await gate;
          return model;
        },
      },
      services.toolService,
      services.provider,
      services.queue,
      services.runRepository,
      services.approvalService,
    );

    const first = collect(agent.run(ask("첫 번째"), new AbortController().signal));
    const second = collect(agent.run(ask("두 번째"), new AbortController().signal));
    // 두 요청 모두 검사를 지난 시점: 자리는 1개만 예약되어 있어야 한다.
    expect(agent.activeRunCount(SYSTEM_ADMIN.id)).toBe(1);
    release();

    const results = (await Promise.all([first, second])).map(finished);
    expect(results.filter((r) => r.stopReason === "completed")).toHaveLength(1);
    expect(results.filter((r) => r.errorMessage?.includes("이미 실행 중"))).toHaveLength(1);
    expect(agent.activeRunCount(SYSTEM_ADMIN.id)).toBe(0);
  });

  it("시작 전 실패(모델 준비 실패)에도 예약한 자리를 돌려준다", async () => {
    const services = createTestServices({ config: { mode: "multi", users: { maxConcurrentRunsPerUser: 1 } } });
    const agent = new AgentService(
      services.configService,
      {
        ensureReady: async () => {
          throw new Error("모델 로드 실패");
        },
      },
      services.toolService,
      services.provider,
      services.queue,
      services.runRepository,
      services.approvalService,
    );
    const end = finished(await collect(agent.run(ask("안녕"), new AbortController().signal)));
    expect(end.stopReason).toBe("error");
    expect(end.errorMessage).toContain("모델 로드 실패");
    expect(agent.activeRunCount(SYSTEM_ADMIN.id)).toBe(0);
  });
});

describe("LoopDetector 번갈아 반복", () => {
  it("A,B,A,B… 반복을 최근 창 안에서 감지한다", () => {
    const detector = new LoopDetector(3);
    const verdicts: string[] = [];
    for (let i = 0; i < 9; i += 1) {
      verdicts.push(detector.record(i % 2 === 0 ? "read_file" : "list_files", i % 2 === 0 ? '{"path":"a"}' : "{}"));
    }
    // 각 호출 4번째(threshold+1)에서 경고, 그다음 종료
    expect(verdicts).toEqual(["ok", "ok", "ok", "ok", "ok", "ok", "warn", "warn", "stop"]);
  });

  it("서로 다른 호출이 섞이면 감지하지 않는다", () => {
    const detector = new LoopDetector(3);
    for (let i = 0; i < 20; i += 1) {
      expect(detector.record("read_file", JSON.stringify({ path: `f${i}` }))).toBe("ok");
    }
  });
});

describe("search_code 정규식 ReDoS 방어", () => {
  const workspace = tempDir("laa-redos-");
  fs.writeFileSync(path.join(workspace, "evil.txt"), `${"a".repeat(40)}b\n`);
  fs.writeFileSync(path.join(workspace, "order.ts"), "export function calculateTotal() {}\n");
  const { toolService } = createTestServices({ config: { paths: { workspaceDir: workspace }, tools: { timeoutSec: 1 } } });
  const search = (args: Record<string, unknown>) =>
    toolService.execute(toolService.getToolsForMode("code"), "search_code", JSON.stringify(args), new AbortController().signal);

  it("파국적 역추적 패턴은 이벤트 루프를 막지 않고 시간 초과 오류를 돌려준다", async () => {
    // 이벤트 루프가 살아 있는지 확인용 타이머
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 20);
    const startedAt = Date.now();
    const result = await search({ query: "(a+)+$", isRegex: true });
    clearInterval(timer);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.code).toBe("TIMEOUT");
    expect(result.output).toContain("정규식 검사가 시간 안에 끝나지 않았습니다");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    // 메인 스레드에서 돌았다면 타이머가 거의 실행되지 못한다.
    expect(ticks).toBeGreaterThan(10);
  });

  it("정상 정규식·일반 문자열 검색은 결과 형식이 그대로다", async () => {
    const regex = await search({ query: "calc\\w+Total", isRegex: true });
    expect(regex.ok && regex.output).toContain("order.ts:1: export function calculateTotal() {}");
    const literal = await search({ query: "(a+)+$" });
    expect(literal.ok && literal.output).toContain("일치하는 내용이 없습니다");
  });

  it("너무 긴 정규식은 거부한다", async () => {
    const result = await search({ query: "a".repeat(201), isRegex: true });
    expect(!result.ok && result.code).toBe("INVALID_ARGUMENTS");
  });
});

describe("DuckDB 세션 중단 리스너", () => {
  it("세션을 닫은 뒤 중단 신호가 와도 오류가 나지 않는다", async () => {
    const { configService } = createTestServices();
    const session = await DuckDbSession.create(configService.get().data, configService.getPaths().duckdbExtensionDir);
    const controller = new AbortController();
    session.bindAbort(controller.signal);
    await session.close();
    expect(() => controller.abort()).not.toThrow();
  });
});

describe("DuckDB 인터넷 접근 차단", () => {
  it("모델 SQL로 확장 설치·원격 URL 읽기를 할 수 없다", async () => {
    const { configService } = createTestServices();
    const session = await DuckDbSession.create(configService.get().data, configService.getPaths().duckdbExtensionDir);
    try {
      await session.lockDown();
      await expect(session.query("INSTALL httpfs", 10)).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
      await expect(session.query("SELECT * FROM read_csv('https://example.com/a.csv')", 10)).rejects.toMatchObject({
        code: "EXECUTION_ERROR",
      });
      // 확장 저장소가 인터넷 주소가 아니고, 원격 파일 시스템이 꺼져 있어야 한다.
      const settings = await session.query(
        "SELECT name, value FROM duckdb_settings() WHERE name IN ('autoinstall_known_extensions', 'allow_community_extensions', 'custom_extension_repository', 'autoinstall_extension_repository', 'disabled_filesystems')",
        10,
      );
      const values = Object.fromEntries(settings.rows.map((row) => [String(row.name), String(row.value)]));
      expect(values.autoinstall_known_extensions).toBe("false");
      expect(values.allow_community_extensions).toBe("false");
      expect(values.custom_extension_repository).not.toMatch(/^https?:/);
      expect(values.autoinstall_extension_repository).not.toMatch(/^https?:/);
      expect(values.disabled_filesystems).toMatch(/HTTPFileSystem/);
    } finally {
      await session.close();
    }
  });
});

describe("쉘 정책 – 위험한 git 옵션·PowerShell 확장", () => {
  const root = tempDir("laa-shell-fix-");
  const evaluateWith = (policy: ShellPolicy, command: string) =>
    evaluateShellCommand({ policy, command, cwd: ".", workspace: root, channel: "web", role: "admin" });
  const direct = shellPolicySchema.parse({ mode: "enabled" });

  it("git diff/log의 파일 쓰기·프로그램 실행 옵션을 거부한다", () => {
    for (const command of [
      "git diff --output=x",
      "git diff --output x",
      "git log -p --outp=C:/temp/x.txt",
      "git diff --ext-diff",
      "git log --textconv",
      "git -c core.pager=calc log",
      "git -C C:/other diff",
      "git --exec-path=C:/evil diff",
      "git diff --no-index C:/secret.txt a.txt",
    ]) {
      expect(evaluateWith(direct, command).action, command).toBe("deny");
    }
  });

  it("정상 git 읽기 명령과 비슷한 이름의 안전한 옵션은 그대로 허용한다", () => {
    for (const command of ["git diff --stat", "git diff --text", "git log -c", "git log --oneline -5", "git diff --no-ext-diff"]) {
      expect(evaluateWith(direct, command).action, command).toBe("auto");
    }
  });

  it("배포 설정 파일의 정책도 위험한 git 옵션을 거부한다", () => {
    const shipped = new FileConfigRepository("config/agent.config.jsonc").load().shell;
    const policy = { ...shipped, mode: "enabled" as const };
    expect(evaluateWith(policy, "git diff --output=x").action).toBe("deny");
    expect(evaluateWith(policy, "git diff --stat").action).toBe("auto");
  });

  it("PowerShell 방식에서는 따옴표 안의 $(…)·$변수·백틱도 거부한다", () => {
    const powershell = shellPolicySchema.parse({ mode: "enabled", shell: "powershell" });
    expect(evaluateWith(powershell, 'git log "$(calc)"').action).toBe("deny");
    expect(evaluateWith(powershell, 'git log "$env:USERNAME"').action).toBe("deny");
    expect(evaluateWith(powershell, 'git log "a`nb"').action).toBe("deny");
    expect(evaluateWith(powershell, "git log --oneline").action).toBe("auto");
    // direct 방식은 쉘 해석이 없으므로 영향 없음
    expect(evaluateWith(direct, 'git log "$(calc)"').action).toBe("auto");
  });
});

describe("AsyncEventChannel", () => {
  it("소비자가 반복을 그만두면 이후 이벤트는 버린다", async () => {
    const channel = new AsyncEventChannel<number>();
    channel.push(1);
    channel.push(2);
    for await (const value of channel) {
      expect(value).toBe(1);
      break;
    }
    channel.push(3);
    const buffer = (channel as unknown as { buffer: number[] }).buffer;
    expect(buffer).toHaveLength(0);
  });
});

describe("search_documents 타임아웃", () => {
  it("임베딩 서버 기동 시간을 감안해 기본 Tool 타임아웃보다 길다", () => {
    const { configService } = createTestServices({ config: { embedding: { manageProcess: true } } });
    const config = configService.get();
    expect(searchDocumentsTool.timeoutSec(config)).toBe(config.runtime.loadTimeoutSec + config.embedding.requestTimeoutSec);
    expect(searchDocumentsTool.timeoutSec(config)).toBeGreaterThan(config.tools.timeoutSec);
  });
});
