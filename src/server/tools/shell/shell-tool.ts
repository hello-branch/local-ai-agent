/**
 * run_shell Tool (설계서 §8.3, 위험도 dangerous)
 * =============================================================================
 * 쉘 정책(shell.mode)이 enabled일 때만 모델에게 보인다.
 * 실행 전 ShellPolicyEngine 판정에 따라
 *   auto → 바로 실행 / ask → 사용자 승인 후 실행 / deny → 실행하지 않고 이유를 모델에게 알림
 * "이 세션 동안 허용"을 고르면 같은 세션에서 똑같은 명령은 다시 묻지 않는다.
 */
import { z } from "zod";
import { truncateText } from "../truncate";
import { defineTool } from "../types";
import { evaluateShellCommand } from "./shell-policy-engine";
import { runShellCommand } from "./shell-runner";

interface ShellState {
  argv: string[];
  cwd: string;
}

/**
 * "이 세션 동안 허용"의 키.
 * - 실행 위치는 모델이 준 상대 경로(".")가 아니라 판정된 절대 경로를 쓴다.
 *   같은 탭에서 작업 폴더를 바꾸면 다른 키가 되어 다시 승인을 받는다.
 * - argv는 JSON으로 직렬화한다. 공백으로 이으면 `foo "a b"`와 `foo a b`가 같은 키가 된다.
 */
export function shellGrantKey(argv: readonly string[], resolvedCwd: string): string {
  return `shell:${JSON.stringify(argv)}@${resolvedCwd}`;
}

export const runShellTool = defineTool({
  name: "run_shell",
  description:
    "작업 폴더에서 명령 한 줄을 실행하고 출력과 종료 코드를 돌려준다(예: git status, npm test). 정책에 따라 자동 실행·사용자 승인·거부가 결정된다. 파이프(|)·리다이렉트(>)·명령 연결(&&, ;)은 쓸 수 없다.",
  riskLevel: "dangerous",
  isAvailable: (config) => config.shell.mode === "enabled",
  // 명령 실행 시간 + 마무리 여유 5초
  timeoutSec: (config) => config.shell.timeoutSec + 5,
  inputSchema: z.object({
    command: z.string().min(1).max(2_000).describe("실행할 명령. 예: git status"),
    cwd: z.string().default(".").describe("실행 위치(작업 폴더 기준)"),
    reason: z.string().max(500).optional().describe("실행 이유 (승인 화면에 표시)"),
  }),
  async prepare({ command, cwd, reason }, context) {
    const decision = evaluateShellCommand({
      policy: context.config.shell,
      command,
      cwd,
      workspace: context.workspace,
      channel: context.channel,
      // [Phase 3] 로그인 사용자의 역할로 규칙의 roles를 판정한다.
      role: context.user.role,
    });
    if (decision.action === "deny" || !decision.cwd) return { type: "deny", reason: decision.reason };

    const state: ShellState = { argv: decision.argv, cwd: decision.cwd };
    if (decision.action === "auto") return { type: "run", state };
    return {
      type: "approval",
      state,
      approval: {
        title: "명령 실행",
        kind: "command",
        detail: `> ${command}\n\n실행 위치: ${cwd}\n판정: ${decision.reason}`,
        reason: reason ?? null,
        ruleId: decision.ruleId,
        allowSessionScope: true,
        grantKey: shellGrantKey(decision.argv, decision.cwd),
      },
    };
  },
  async execute({ command }, context, state) {
    const { shell } = context.config;
    const result = await runShellCommand({
      argv: state.argv,
      commandText: command,
      cwd: state.cwd,
      mode: shell.shell,
      timeoutSec: shell.timeoutSec,
      signal: context.signal,
    });
    const status = result.timedOut ? `시간 초과(${shell.timeoutSec}초)로 중단됨` : `종료 코드 ${result.exitCode ?? "알 수 없음"}`;
    const body = truncateText(result.output.trim() || "(출력 없음)", shell.maxOutputChars);
    return `$ ${command}\n${status}${result.truncated ? " (출력이 커서 일부만 수집)" : ""}\n${body}`;
  },
});
