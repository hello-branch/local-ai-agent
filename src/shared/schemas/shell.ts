/**
 * 쉘 실행 정책 스키마 (설계서 §8.4 ShellPolicyEngine)
 * =============================================================================
 * "설정과 승인에 따라 적용 범위 결정" 요구사항을 규칙으로 표현한다.
 *
 * 판정 순서 (ShellPolicyEngine)
 *   1. mode가 disabled면 거부
 *   2. 웹 UI가 아닌 채널(IDE·MCP)이면 거부
 *   3. 연산자(| > < & ; ` $( ) 등)가 있고 allowOperators=false면 거부
 *   4. 작업 디렉터리가 작업 폴더 밖이면 거부
 *   5. denyRules와 일치하면 거부 (항상 최우선)
 *   6. rules 중 가장 구체적인 규칙의 action (auto / ask / deny)
 *   7. 일치하는 규칙이 없으면 defaultAction
 *
 * 규칙 일치 방식
 *   - exact  : 명령 전체가 정확히 같음 (공백 개수 차이는 무시)
 *   - prefix : 명령을 단어로 나눴을 때 앞부분이 pattern의 단어들과 같음
 *              예) pattern "git log" → "git log --oneline -5" 일치, "git logx" 불일치
 *   - regex  : 정규식 (명령 전체 문자열 기준, 대소문자 무시)
 *   prefix·exact도 Windows 관례에 맞춰 대소문자를 구분하지 않는다.
 */
import { z } from "zod";

export const shellMatchSchema = z.enum(["exact", "prefix", "regex"]);
export const shellActionSchema = z.enum(["auto", "ask", "deny"]);
export type ShellAction = z.infer<typeof shellActionSchema>;

export const shellRuleSchema = z.object({
  /** 규칙 식별자 (감사 로그·시뮬레이터 표시용) */
  id: z.string().min(1),
  /** 일치 패턴 */
  pattern: z.string().min(1),
  match: shellMatchSchema,
  /** auto: 바로 실행 / ask: 사용자 승인 후 실행 / deny: 거부 */
  action: shellActionSchema,
  /** 이 규칙을 쓸 수 있는 역할 (Phase 2는 단일 사용자 = admin) */
  roles: z.array(z.enum(["admin", "user"])).default(["admin", "user"]),
  description: z.string().optional(),
});
export type ShellRule = z.infer<typeof shellRuleSchema>;

export const shellPolicySchema = z.object({
  /** disabled면 run_shell Tool 자체를 모델에게 보여 주지 않는다. (기본: 꺼짐) */
  mode: z.enum(["disabled", "enabled"]).default("disabled"),
  /**
   * 실행 방식
   *  - direct     : 쉘 없이 실행 파일을 직접 실행 (가장 안전, 권장). .cmd/.bat은 cmd로 실행하되 위험 문자 차단
   *  - powershell : powershell -NoProfile -NonInteractive -Command
   *                 (주의: PowerShell은 큰따옴표 안의 $(…)·$변수·백틱을 확장하므로 이 방식에서는 $·`가 든 명령을 모두 거부한다)
   *  - cmd        : cmd.exe /d /s /c
   */
  shell: z.enum(["direct", "powershell", "cmd"]).default("direct"),
  /** 일치 규칙이 없을 때의 동작 */
  defaultAction: z.enum(["ask", "deny"]).default("ask"),
  /** 파이프·리다이렉트·명령 연결 연산자 허용 여부 */
  allowOperators: z.boolean().default(false),
  /** 승인 범위 기본값: once(이번만) / session(이 대화 세션 동안 같은 명령 자동 허용) */
  approvalScope: z.enum(["once", "session"]).default("once"),
  /** 명령 1회 실행 제한 시간(초) */
  timeoutSec: z.number().int().min(1).max(1_800).default(60),
  /** 결과(표준 출력+오류)를 모델에 넘길 때 최대 글자 수 */
  maxOutputChars: z.number().int().min(500).max(200_000).default(10_000),
  /** 허용·확인 규칙 */
  rules: z.array(shellRuleSchema).default([
    { id: "git-read", pattern: "git status", match: "prefix", action: "auto", roles: ["admin", "user"] },
    { id: "git-diff", pattern: "git diff", match: "prefix", action: "auto", roles: ["admin", "user"] },
    { id: "git-log", pattern: "git log", match: "prefix", action: "auto", roles: ["admin", "user"] },
    { id: "node-version", pattern: "node --version", match: "exact", action: "auto", roles: ["admin", "user"] },
    { id: "npm-test", pattern: "npm test", match: "prefix", action: "ask", roles: ["admin", "user"] },
    { id: "npm-lint", pattern: "npm run lint", match: "prefix", action: "ask", roles: ["admin", "user"] },
    { id: "tsc", pattern: "npx tsc --noEmit", match: "prefix", action: "ask", roles: ["admin", "user"] },
    { id: "python-script", pattern: "^python [\\w./-]+\\.py( .*)?$", match: "regex", action: "ask", roles: ["admin"] },
  ]),
  /** 항상 거부할 명령 (rules보다 우선) */
  denyRules: z
    .array(z.object({ pattern: z.string().min(1), match: shellMatchSchema }))
    .default([
      { pattern: "rm", match: "prefix" },
      { pattern: "del", match: "prefix" },
      { pattern: "erase", match: "prefix" },
      { pattern: "rmdir", match: "prefix" },
      { pattern: "rd", match: "prefix" },
      { pattern: "format", match: "prefix" },
      { pattern: "Remove-Item", match: "prefix" },
      { pattern: "reg", match: "prefix" },
      { pattern: "sc", match: "prefix" },
      { pattern: "net", match: "prefix" },
      { pattern: "shutdown", match: "prefix" },
      { pattern: "curl", match: "prefix" },
      { pattern: "wget", match: "prefix" },
      { pattern: "Invoke-WebRequest", match: "prefix" },
      // PowerShell 인코딩 명령(난독화) 차단
      { pattern: "\\s-(enc|encodedcommand)\\b", match: "regex" },
      // 원격 반영·되돌릴 수 없는 git 명령 차단
      { pattern: "\\bgit\\s+(push|reset\\s+--hard|clean)\\b", match: "regex" },
      // 읽기 명령(git diff/log)을 파일 쓰기·프로그램 실행·작업 폴더 밖 접근으로 바꾸는 git 옵션 차단
      // (약어·전역 -C 등은 엔진 내장 검사 findUnsafeGitOption이 설정과 무관하게 항상 더 정밀하게 막는다)
      {
        pattern: "^git\\s(?:.*\\s)?--(?:output|ext-diff|textconv|exec|upload-pack|receive-pack|open-files-in-pager|no-index)(?:=|\\s|$)",
        match: "regex",
      },
      { pattern: "^git\\s+(?:-c|--config-env|--exec-path)(?:=|\\s|$)", match: "regex" },
    ]),
});
export type ShellPolicy = z.infer<typeof shellPolicySchema>;

/** POST /api/shell/simulate 요청 – 명령이 어떻게 판정되는지 미리 확인 */
export const shellSimulateSchema = z.object({
  command: z.string().min(1).max(2_000),
  /** 작업 폴더 기준 실행 위치 */
  cwd: z.string().default("."),
});
export type ShellSimulateRequest = z.infer<typeof shellSimulateSchema>;

/** 판정 결과 (시뮬레이터·감사 로그 공용) */
export interface ShellDecision {
  action: "auto" | "ask" | "deny";
  /** 판정 근거 (한국어) */
  reason: string;
  /** 일치한 규칙 ID (기본 동작이면 null) */
  ruleId: string | null;
  /** 해석된 실행 파일과 인자 */
  argv: string[];
}
