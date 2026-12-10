/**
 * 명령 문자열 해석 – 실행 파일·인자 분리와 위험 연산자 탐지 (설계서 §8.4 판정 2단계)
 * =============================================================================
 * 쉘을 거치지 않고(direct) 실행하려면 명령을 "실행 파일 + 인자 배열"로 나눠야 한다.
 * 큰따옴표·작은따옴표로 감싼 부분은 공백이 있어도 인자 하나로 본다.
 *
 * 따옴표 밖의 아래 문자는 "연산자"로 보고 기록한다. (allowOperators=false면 거부)
 *   |  &  ;  <  >  `  $(  줄바꿈
 * 파이프·리다이렉트·명령 연결로 허용 규칙을 우회하는 것(예: "git status & del *.*")을 막기 위함이다.
 */
export interface ParsedCommand {
  argv: string[];
  /** 따옴표 밖에서 발견한 연산자 */
  operators: string[];
  /** 따옴표가 닫히지 않음 */
  unterminatedQuote: boolean;
}

export function parseCommand(command: string): ParsedCommand {
  const argv: string[] = [];
  const operators: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  const push = () => {
    if (hasToken) argv.push(current);
    current = "";
    hasToken = false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (ch === "\n" || ch === "\r") operators.push("줄바꿈");
      push();
      continue;
    }
    if ("|&;<>`".includes(ch)) {
      operators.push(ch);
      push();
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      operators.push("$(");
      push();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  push();
  return { argv, operators: [...new Set(operators)], unterminatedQuote: quote !== null };
}

/**
 * 실행 파일 이름 정규화: 경로·확장자 제거, 소문자 (규칙 비교용)
 * 주의: 경로를 떼므로 ".\\git.bat"도 "git"이 된다. 정책 판정에서는 경로가 붙은 실행 파일을
 * 먼저 거부해야 한다(shell-policy-engine 4-2). git 강화 대상 판별(isGitProgram)에는 넓게 잡는 편이 안전하다.
 */
export function normalizeProgram(program: string): string {
  const base = program.split(/[\\/]/).pop() ?? program;
  return base.replace(/\.(exe|cmd|bat|com|ps1)$/i, "").toLowerCase();
}
