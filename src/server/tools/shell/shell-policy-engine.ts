/**
 * ShellPolicyEngine – 쉘 명령 실행 여부 판정 (설계서 §8.4)
 * =============================================================================
 * 판정 순서 (먼저 걸리는 단계에서 결정)
 *   1. 정책 mode가 disabled              → deny
 *   2. 채널이 웹 UI가 아님(IDE·MCP)        → deny  (서버 쉘은 승인 화면이 있는 웹 UI에서만)
 *   3. 빈 명령·닫히지 않은 따옴표           → deny
 *   4. 연산자 사용 + allowOperators=false → deny
 *      실행 파일에 경로(\ / :)가 붙음        → deny  (판정 이름과 실제 실행 파일이 달라지는 것 방지)
 *      (shell=powershell이면 따옴표 안의 $·백틱도 deny – PowerShell이 "…" 안을 확장하므로)
 *   5. 작업 디렉터리가 작업 폴더 밖         → deny
 *   6. 내장 거부(위험한 git 옵션) 또는 denyRules 일치 → deny  (항상 rules보다 우선)
 *   7. rules 중 가장 구체적인 규칙          → 그 규칙의 action (역할이 맞지 않으면 deny)
 *        구체성: exact > prefix(단어 수가 많을수록) > regex
 *        같은 구체성이면 더 엄격한 쪽(deny > ask > auto)
 *   8. 일치 규칙 없음                      → defaultAction
 *
 * 비교는 Windows 관례에 맞춰 대소문자를 구분하지 않고,
 * 실행 파일은 확장자를 뗀 이름으로 비교한다. (git.exe → git)
 * 경로가 붙은 실행 파일(.\git.bat, C:\x\git.exe)은 판정 전에 거부한다. 이름만 같은 다른 프로그램이
 * "git" 규칙으로 자동 실행되는 것을 막기 위함이다. 실행 파일은 PATH에서만 찾는다(shell-runner).
 */
import type { ShellDecision, ShellPolicy, ShellRule } from "@/shared/schemas/shell";
import { resolveToolPath, type Workspace } from "../path-guard";
import { normalizeProgram, parseCommand } from "./command-parser";

type MatchSpec = Pick<ShellRule, "pattern" | "match">;

/** 비교용 단어 목록 (첫 단어는 실행 파일 이름 정규화) */
function comparableTokens(argv: string[]): string[] {
  return argv.map((token, index) => (index === 0 ? normalizeProgram(token) : token.toLowerCase()));
}

/** 규칙 일치 여부와 구체성 점수 (불일치면 null) */
function matchScore(rule: MatchSpec, tokens: string[], commandText: string): number | null {
  if (rule.match === "regex") {
    try {
      return new RegExp(rule.pattern, "i").test(commandText) ? 10 : null;
    } catch {
      return null; // 잘못된 정규식 규칙은 무시
    }
  }
  const patternTokens = comparableTokens(parseCommand(rule.pattern).argv);
  if (patternTokens.length === 0) return null;
  if (rule.match === "exact") {
    return patternTokens.length === tokens.length && patternTokens.every((t, i) => t === tokens[i])
      ? 1_000 + patternTokens.length
      : null;
  }
  // prefix: 단어 단위 앞부분 일치
  return patternTokens.length <= tokens.length && patternTokens.every((t, i) => t === tokens[i])
    ? 100 + patternTokens.length
    : null;
}

const STRICTNESS = { deny: 3, ask: 2, auto: 1 } as const;

// -----------------------------------------------------------------------------
// 내장 거부: 위험한 git 옵션 (설정과 무관하게 항상 적용)
// -----------------------------------------------------------------------------
// "git diff"·"git log"는 prefix + auto 규칙이라 뒤에 붙는 옵션을 검사하지 않는다.
// 그런데 아래 옵션은 읽기 명령을 쓰기·프로그램 실행·작업 폴더 밖 접근으로 바꾼다.
// 설정의 denyRules를 사용자가 바꿔도 빠지지 않도록 엔진에 내장한다.

/** git 바로 뒤(하위 명령 앞)에 오는 전역 옵션 중 거부할 것 (git.c는 약어를 허용하지 않음) */
const GIT_DENIED_GLOBAL_OPTIONS = new Set([
  "-c", // 설정 주입: core.pager, diff.external 등으로 임의 프로그램 실행
  "--config-env",
  "-C", // 실행 위치 변경 → 작업 폴더 밖 저장소 접근
  "--git-dir",
  "--work-tree",
  "--exec-path", // 하위 명령을 찾을 폴더 변경 → 임의 프로그램 실행
]);
/** 값을 다음 단어로 받는 전역 옵션 (하위 명령 위치를 찾을 때 값을 건너뛴다) */
const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set(["--namespace", "--super-prefix"]);

/**
 * 하위 명령 뒤에서 거부할 긴 옵션 (git parse-options는 고유한 약어를 허용하므로 약어도 막는다)
 * 주의: "-o"는 git log/diff의 옵션이 아니므로(format-patch 전용) 여기서 다루지 않는다.
 */
const GIT_DENIED_LONG_OPTIONS = [
  "output", // diff·log 결과를 파일로 저장 (작업 폴더 밖 쓰기 가능)
  "ext-diff", // 외부 diff 프로그램 실행
  "textconv", // 텍스트 변환 필터 프로그램 실행
  "exec", // rebase 등에서 명령 실행
  "upload-pack", // fetch·clone 시 원격 쪽 프로그램 지정 (로컬 경로면 임의 실행)
  "receive-pack",
  "open-files-in-pager", // git grep 결과를 지정 프로그램으로 열기
  "no-index", // 저장소와 무관한 임의 경로 비교 → 작업 폴더 밖 파일 읽기
];
/** 위 목록의 약어처럼 보이지만 그 자체로 정상 옵션인 이름 */
const GIT_SAFE_EXACT_OPTIONS = new Set(["text"]);

/** git 명령의 위험 옵션을 찾는다. 없으면 null, 있으면 거부 사유 */
export function findUnsafeGitOption(argv: string[]): string | null {
  if (argv.length === 0 || normalizeProgram(argv[0]!) !== "git") return null;

  // 1) 전역 옵션 (git <전역 옵션…> <하위 명령> …)
  let index = 1;
  while (index < argv.length && argv[index]!.startsWith("-")) {
    const token = argv[index]!;
    const name = token.startsWith("--") ? token.split("=")[0]! : token.slice(0, 2);
    if (GIT_DENIED_GLOBAL_OPTIONS.has(name)) return `git 전역 옵션 ${name}은(는) 허용되지 않습니다.`;
    index += GIT_GLOBAL_OPTIONS_WITH_VALUE.has(token) ? 2 : 1;
  }

  // 2) 하위 명령 뒤의 옵션 ("--" 뒤는 경로이므로 검사하지 않음)
  for (const token of argv.slice(index + 1)) {
    if (token === "--") break;
    if (!token.startsWith("--")) continue;
    const name = token.slice(2).split("=")[0]!.toLowerCase();
    if (GIT_SAFE_EXACT_OPTIONS.has(name)) continue;
    const hit = GIT_DENIED_LONG_OPTIONS.find((denied) => name === denied || (name.length >= 3 && denied.startsWith(name)));
    if (hit) return `git 옵션 --${hit}은(는) 파일 쓰기·프로그램 실행·작업 폴더 밖 접근이 가능해 허용되지 않습니다.`;
  }
  return null;
}

/**
 * PowerShell 실행 방식에서 거부할 문자.
 * 명령 해석기는 큰따옴표 안을 글자 그대로 보지만, PowerShell은 "…" 안의 $(…)·$변수를 펼치고
 * 백틱(`)을 이스케이프로 해석한다. → 따옴표 안에 숨긴 하위 식으로 허용 규칙을 우회할 수 있다.
 */
function findPowerShellExpansion(command: string): string | null {
  if (command.includes("$")) return "$ (변수·하위 식 $(…) 확장)";
  if (command.includes("`")) return "` (백틱 이스케이프)";
  return null;
}

export interface ShellEvaluation extends ShellDecision {
  /** 실행 위치 절대 경로 (deny면 null일 수 있음) */
  cwd: string | null;
}

export function evaluateShellCommand(params: {
  policy: ShellPolicy;
  command: string;
  cwd: string;
  /** 작업 공간 (문자열이면 그 폴더 하나) */
  workspace: Workspace | string;
  channel: "web" | "ide" | "mcp";
  role: "admin" | "user";
}): ShellEvaluation {
  const { policy, command, channel, role } = params;
  const parsed = parseCommand(command.trim());
  const deny = (reason: string, ruleId: string | null = null): ShellEvaluation => ({
    action: "deny",
    reason,
    ruleId,
    argv: parsed.argv,
    cwd: null,
  });

  // 1~4
  if (policy.mode === "disabled") return deny("쉘 실행이 꺼져 있습니다(shell.mode=disabled).");
  if (channel !== "web") return deny("쉘 명령은 승인 화면이 있는 웹 UI에서만 실행할 수 있습니다.");
  if (parsed.argv.length === 0) return deny("빈 명령입니다.");
  if (parsed.unterminatedQuote) return deny("따옴표가 닫히지 않았습니다.");
  if (parsed.operators.length > 0 && !policy.allowOperators) {
    return deny(`연산자(${parsed.operators.join(" ")})는 허용되지 않습니다. 명령을 하나씩 실행하세요.`);
  }
  // 4-1. PowerShell 실행 방식: 따옴표 안의 확장 문법도 거부 (direct·cmd는 해당 없음)
  if (policy.shell === "powershell") {
    const expansion = findPowerShellExpansion(command);
    if (expansion) {
      return deny(`PowerShell 실행 방식에서는 ${expansion}을(를) 쓸 수 없습니다. 따옴표 안에서도 확장되어 허용 규칙을 우회할 수 있습니다.`);
    }
  }

  // 4-2. 경로가 붙은 실행 파일 거부 (예: .\git.bat status → 규칙상 "git status"로 보이지만 작업 폴더의 배치 파일이 실행됨)
  if (/[\\/:]/.test(parsed.argv[0]!)) {
    return deny(`실행 파일에는 경로를 붙일 수 없습니다(${parsed.argv[0]}). PATH에 있는 프로그램 이름만 쓰세요.`, "deny:builtin-program-path");
  }

  // 5
  let cwd: string;
  try {
    // 명령은 파일을 바꿀 수 있으므로 쓰기 권한 기준으로 위치를 검사한다(공용 폴더는 관리자만).
    cwd = resolveToolPath(params.workspace, params.cwd, { write: true });
  } catch {
    return deny(`작업 폴더 밖에서는 실행할 수 없습니다: ${params.cwd}`);
  }

  const tokens = comparableTokens(parsed.argv);
  const commandText = [tokens[0], ...parsed.argv.slice(1)].join(" ");

  // 6. 내장 거부(위험한 git 옵션) → 설정의 denyRules
  const unsafeGit = findUnsafeGitOption(parsed.argv);
  if (unsafeGit) return { ...deny(unsafeGit, "deny:builtin-git-option"), cwd };
  const denied = policy.denyRules.find((rule) => matchScore(rule, tokens, commandText) !== null);
  if (denied) return { ...deny(`거부 규칙에 해당합니다: ${denied.pattern}`, `deny:${denied.pattern}`), cwd };

  // 7
  let best: { rule: ShellRule; score: number } | null = null;
  for (const rule of policy.rules) {
    const score = matchScore(rule, tokens, commandText);
    if (score === null) continue;
    if (
      !best ||
      score > best.score ||
      (score === best.score && STRICTNESS[rule.action] > STRICTNESS[best.rule.action])
    ) {
      best = { rule, score };
    }
  }
  if (best) {
    if (!best.rule.roles.includes(role)) {
      return { ...deny(`규칙 '${best.rule.id}'은(는) ${role} 역할에 허용되지 않습니다.`, best.rule.id), cwd };
    }
    const label = { auto: "자동 실행", ask: "승인 후 실행", deny: "거부" }[best.rule.action];
    return {
      action: best.rule.action,
      reason: `규칙 '${best.rule.id}'(${best.rule.pattern})에 따라 ${label}`,
      ruleId: best.rule.id,
      argv: parsed.argv,
      cwd,
    };
  }

  // 8
  return {
    action: policy.defaultAction,
    reason: policy.defaultAction === "ask" ? "일치하는 규칙이 없어 기본값(승인 후 실행)을 적용합니다." : "일치하는 규칙이 없어 기본값(거부)을 적용합니다.",
    ruleId: null,
    argv: parsed.argv,
    cwd,
  };
}
