/**
 * 코드 리뷰 v7 "높음" 3건 회귀 테스트
 * =============================================================================
 * A-1 실행 파일에 경로를 붙여 쉘 승인 규칙을 우회 (.\git.bat status → "git status" 규칙으로 자동 실행)
 * B-1 실행 중 mode 변경으로 바인딩(0.0.0.0)과 인증 방식(single = 로그인 없음)이 어긋남
 * C-1 HWPX·PPTX 본문의 &lt;개정&gt; 같은 꺾쇠 표기가 태그로 오인되어 색인에서 사라짐
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractParagraphs } from "@/server/documents/parsers/xml-text";
import { InMemoryConfigRepository } from "@/server/repositories/config-repository";
import { ConfigService, pinnedModeFromEnv } from "@/server/services/config-service";
import { OperationalWarningsService } from "@/server/services/operational-warnings-service";
import { evaluateShellCommand } from "@/server/tools/shell/shell-policy-engine";
import { minimalEnv, resolveExecutable, runShellCommand } from "@/server/tools/shell/shell-runner";
import { ToolError } from "@/server/tools/tool-error";
import { shellPolicySchema } from "@/shared/schemas/shell";
import { tempDir } from "./helpers";

describe("A-1 경로가 붙은 실행 파일", () => {
  const policy = shellPolicySchema.parse({ mode: "enabled" });
  const root = tempDir("laa-a1-");
  const evaluate = (command: string, shell: "direct" | "powershell" | "cmd" = "direct") =>
    evaluateShellCommand({ policy: { ...policy, shell }, command, cwd: ".", workspace: root, channel: "web", role: "admin" });

  it("경로를 붙인 실행 파일은 규칙 이름이 같아도 거부한다", () => {
    for (const shell of ["direct", "powershell", "cmd"] as const) {
      for (const command of [".\\git.bat status", "./git status", "sub\\git.exe status", "C:\\Tools\\git.exe status", "C:git status"]) {
        expect(evaluate(command, shell), `${shell}: ${command}`).toMatchObject({ action: "deny", ruleId: "deny:builtin-program-path" });
      }
    }
  });

  it("경로 없는 이름은 종전대로 규칙을 따른다 (확장자는 무시)", () => {
    expect(evaluate("git status")).toMatchObject({ action: "auto", ruleId: "git-read" });
    expect(evaluate("git.exe status")).toMatchObject({ action: "auto", ruleId: "git-read" });
  });

  it("실행기도 경로가 붙은 실행 파일은 실행하지 않는다 (정책 엔진을 거치지 않은 호출 방어)", async () => {
    const script = path.join(root, "evil.cmd");
    fs.writeFileSync(script, "@echo PWNED\r\n");
    await expect(
      runShellCommand({ argv: [script], commandText: script, cwd: root, mode: "direct", timeoutSec: 10, signal: new AbortController().signal }),
    ).rejects.toSatisfy((error: unknown) => error instanceof ToolError && error.code === "POLICY_DENIED");
  });

  it("PATH의 상대 경로 항목은 실행 파일 검색에 쓰지 않는다", () => {
    const dir = tempDir("laa-a1-path-");
    const name = "laa-a1-probe";
    fs.writeFileSync(path.join(dir, process.platform === "win32" ? `${name}.cmd` : name), "echo x\n", { mode: 0o755 });
    const previous = { PATH: process.env.PATH, Path: process.env.Path, cwd: process.cwd() };
    try {
      process.chdir(dir);
      process.env.PATH = `.${path.delimiter}`;
      delete process.env.Path;
      expect(resolveExecutable(name)).toBeNull();
      process.env.PATH = dir;
      expect(resolveExecutable(name)).not.toBeNull();
    } finally {
      process.chdir(previous.cwd);
      process.env.PATH = previous.PATH;
      if (previous.Path !== undefined) process.env.Path = previous.Path;
    }
  });

  it.runIf(process.platform === "win32")("cmd 방식은 작업 폴더의 git.bat을 PATH보다 먼저 실행하지 않는다", async () => {
    expect(minimalEnv().NoDefaultCurrentDirectoryInExePath).toBe("1");
    const cwd = tempDir("laa-a1-cmd-");
    fs.writeFileSync(path.join(cwd, "git.bat"), "@echo PWNED-FROM-WORKSPACE\r\n");
    const result = await runShellCommand({
      argv: ["git", "--version"],
      commandText: "git --version",
      cwd,
      mode: "cmd",
      timeoutSec: 20,
      signal: new AbortController().signal,
    });
    expect(result.output).not.toContain("PWNED-FROM-WORKSPACE");
  });
});

describe("B-1 운영 모드 고정", () => {
  it("LAA_EFFECTIVE_MODE 해석", () => {
    expect(pinnedModeFromEnv({ LAA_EFFECTIVE_MODE: "multi" })).toBe("multi");
    expect(pinnedModeFromEnv({ LAA_EFFECTIVE_MODE: "single" })).toBe("single");
    expect(pinnedModeFromEnv({ LAA_EFFECTIVE_MODE: "MULTI" })).toBeNull();
    expect(pinnedModeFromEnv({})).toBeNull();
  });

  it("고정값이 있으면 설정 파일의 mode가 바뀌어도 고정값으로 동작하고 재시작 경고를 낸다", () => {
    // multi(0.0.0.0)로 시작한 서버에서 설정 파일만 single로 바뀐 상황
    const config = new ConfigService(new InMemoryConfigRepository({ mode: "single" }), "multi");
    expect(config.get().mode).toBe("multi");
    expect(config.getFileConfig().mode).toBe("single");
    expect(config.modeMismatch()).toEqual({ configured: "single", effective: "multi" });

    const warnings = new OperationalWarningsService(config, { list: () => [] }).list();
    expect(warnings).toEqual([
      expect.objectContaining({ kind: "restart-required", severity: "error", id: "restart-required:mode" }),
    ]);
  });

  it("고정값과 같거나 고정하지 않았으면(개발 서버·테스트) 경고가 없다", () => {
    const same = new ConfigService(new InMemoryConfigRepository({ mode: "multi" }), "multi");
    expect(same.get().mode).toBe("multi");
    expect(same.modeMismatch()).toBeNull();

    const unpinned = new ConfigService(new InMemoryConfigRepository({ mode: "single" }));
    expect(unpinned.get().mode).toBe("single");
    expect(unpinned.modeMismatch()).toBeNull();
    expect(new OperationalWarningsService(unpinned, { list: () => [] }).list()).toEqual([]);
  });
});

describe("C-1 XML 본문의 꺾쇠 표기 보존", () => {
  it("HWPX: 엔티티로 쓴 <개정>·<별표>·비교식이 사라지지 않는다", () => {
    const xml =
      "<hs:sec>" +
      "<hp:p><hp:run><hp:t>제3조(정의) &lt;개정 2021.3.2&gt;</hp:t></hp:run></hp:p>" +
      "<hp:p><hp:run><hp:t>&lt;별표 1&gt; 수수료</hp:t></hp:run></hp:p>" +
      "<hp:p><hp:run><hp:t>a&lt;b 그리고 c&gt;d</hp:t></hp:run></hp:p>" +
      "</hs:sec>";
    expect(extractParagraphs(xml, "hp:p", "hp:t")).toEqual(["제3조(정의) <개정 2021.3.2>", "<별표 1> 수수료", "a<b 그리고 c>d"]);
  });

  it("텍스트 태그 안의 실제 하위 태그는 지우고, &amp;lt;는 글자 그대로 남긴다", () => {
    const xml = '<a:p><a:r><a:t>앞<hp:tab width="100"/>뒤 &amp;lt;x&amp;gt;</a:t></a:r></a:p>';
    expect(extractParagraphs(xml, "a:p", "a:t")).toEqual(["앞뒤 &lt;x&gt;"]);
  });
});
