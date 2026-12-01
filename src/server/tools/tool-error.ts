/**
 * Tool 실행 오류
 * =============================================================================
 * Tool 내부에서 "모델에게 알려 줄 실패"(파일 없음, 경로 위반, SQL 오류 등)는 ToolError로 던진다.
 * ToolService가 이를 잡아 { ok: false, error } 결과로 바꿔 모델에게 전달하고,
 * 모델은 오류 내용을 보고 다른 방법을 시도한다(자가 교정).
 *
 * 메시지는 모델이 읽고 행동을 고칠 수 있도록 "무엇이 잘못됐고 어떻게 하면 되는지"를 한국어로 쓴다.
 */
export type ToolErrorCode =
  | "UNKNOWN_TOOL" // 등록되지 않은 Tool 이름
  | "TOOL_DISABLED" // 설정에서 꺼진 Tool
  | "INVALID_JSON" // 인자가 JSON이 아님
  | "INVALID_ARGUMENTS" // 인자 스키마 위반
  | "PATH_OUTSIDE_WORKSPACE" // 작업 폴더 밖 접근
  | "NOT_FOUND" // 파일·폴더 없음
  | "TOO_LARGE" // 파일이 너무 큼
  | "UNSUPPORTED" // 지원하지 않는 형식
  | "EXECUTION_ERROR" // 실행 중 오류 (SQL 오류 등)
  | "TIMEOUT" // 실행 시간 초과
  | "CANCELLED" // 사용자 중지
  | "SKIPPED" // 상한·반복 감지로 실행하지 않음
  | "POLICY_DENIED" // [Phase 2] 정책상 실행 불가 (쉘 거부 규칙 등)
  | "USER_DENIED" // [Phase 2] 사용자가 승인하지 않음 (거부·시간 초과)
  | "APPROVAL_UNAVAILABLE"; // [Phase 2] 승인 화면이 없는 경로(IDE·MCP)에서 승인 필요 작업 요청

export class ToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}
