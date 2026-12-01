/**
 * OpenAI 형식 오류 응답 (IDE 게이트웨이 /v1/* 전용)
 * =============================================================================
 * IDE 확장은 OpenAI API 오류 형식만 이해한다.
 *   { "error": { "message": "...", "type": "invalid_request_error", "code": "..." } }
 * 그래서 웹 UI용 ApiResponse 대신 이 형식으로 응답한다. (설계서 §11.3)
 */
import { AppError, errorMessage, isAppError, isZodError } from "../errors";
import { formatZodIssues } from "./api-response";

/** AppError 코드 → OpenAI 오류 type */
const TYPE_BY_CODE: Record<string, string> = {
  VALIDATION_ERROR: "invalid_request_error",
  UNAUTHORIZED: "authentication_error",
  POLICY_VIOLATION: "permission_error",
  NOT_FOUND: "not_found_error",
  RATE_LIMITED: "rate_limit_error",
  CONFLICT: "invalid_request_error",
};

/** 오류를 OpenAI 형식 Response로 변환 */
export function openAiErrorResponse(error: unknown): Response {
  let appError: AppError;
  if (isAppError(error)) {
    appError = error;
  } else if (isZodError(error)) {
    const issues = formatZodIssues(error);
    appError = new AppError("VALIDATION_ERROR", `요청 형식 오류: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
  } else {
    console.error("[gateway] 처리되지 않은 오류:", error);
    appError = new AppError("INTERNAL_ERROR", `서버 내부 오류: ${errorMessage(error)}`);
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  // 요청 수 초과 시 IDE 확장이 자동 재시도 시점을 알 수 있도록 Retry-After 헤더를 붙인다.
  const retryAfter = (appError.details as { retryAfterSec?: number } | undefined)?.retryAfterSec;
  if (appError.code === "RATE_LIMITED" && retryAfter) headers["Retry-After"] = String(retryAfter);

  return new Response(
    JSON.stringify({
      error: {
        message: appError.message,
        type: TYPE_BY_CODE[appError.code] ?? "server_error",
        code: appError.code.toLowerCase(),
      },
    }),
    { status: appError.status, headers },
  );
}
