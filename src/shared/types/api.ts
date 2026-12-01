/**
 * 웹 UI용 API 응답 형식 (설계서 §13)
 * =============================================================================
 * /api/* 엔드포인트는 모두 아래 형식 중 하나로 응답한다.
 *   성공: { success: true,  data: T }
 *   실패: { success: false, error: { code, message, details? } }
 *
 * ※ IDE용 OpenAI 호환 게이트웨이(/v1/*)는 IDE 확장과의 호환을 위해
 *    OpenAI 오류 형식({ error: { message, type, code } })을 따로 쓴다.
 */

/** 오류 코드 목록. 클라이언트는 code로 분기하고, message는 사용자에게 그대로 보여 준다. */
export type ApiErrorCode =
  | "VALIDATION_ERROR" // 요청 형식 오류 (400)
  | "UNAUTHORIZED" // 인증 실패 (401)
  | "NOT_FOUND" // 대상 없음 (404)
  | "CONFLICT" // 현재 상태와 충돌 (예: 이미 실행 중) (409)
  | "RATE_LIMITED" // 요청 수 초과 (429)
  | "POLICY_VIOLATION" // 모델 정책 위반 (403)
  | "RUNTIME_UNAVAILABLE" // llama-server가 준비되지 않음 (503)
  | "QUEUE_TIMEOUT" // 추론 대기열 시간 초과 (503)
  | "UPSTREAM_ERROR" // llama-server 오류 (502)
  | "INTERNAL_ERROR"; // 그 밖의 서버 오류 (500)

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  /** 검증 오류 상세 등 추가 정보 (선택) */
  details?: unknown;
}

export type ApiResponse<T> = { success: true; data: T } | { success: false; error: ApiError };
