/**
 * Route Handler 공통 응답 도우미 (웹 UI용 /api/*)
 * =============================================================================
 * 모든 Controller는 이 함수들로 응답을 만들어 형식을 통일한다.
 *
 * 사용 예)
 *   export async function GET() {
 *     return handleRoute(async () => ok(await service.getSomething()));
 *   }
 */
import { NextResponse } from "next/server";
import { ZodError } from "zod";
import type { ApiResponse } from "@/shared/types/api";
import { AppError, errorMessage, isAppError, isZodError } from "../errors";

/** 성공 응답 생성 */
export function ok<T>(data: T, status = 200): NextResponse<ApiResponse<T>> {
  return NextResponse.json({ success: true, data }, { status });
}

/** AppError → 실패 응답 */
export function fail(error: AppError): NextResponse<ApiResponse<never>> {
  return NextResponse.json(
    {
      success: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    },
    { status: error.status },
  );
}

/**
 * Zod 검증 오류를 사람이 읽기 쉬운 목록으로 바꾼다.
 * 예) [{ path: "limits.maxIterations", message: "Too big: expected number to be <=50" }]
 */
export function formatZodIssues(error: ZodError): { path: string; message: string }[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join(".") || "(root)",
    message: issue.message,
  }));
}

/**
 * Route Handler 본문을 감싸 오류를 일관된 형식으로 바꾼다.
 * - AppError   → 지정된 코드/상태
 * - ZodError   → VALIDATION_ERROR(400) + 항목별 상세
 * - 그 밖의 오류 → INTERNAL_ERROR(500). 상세 내용은 서버 콘솔에만 기록
 */
export async function handleRoute(
  handler: () => Promise<Response>,
): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    if (isAppError(error)) return fail(error);
    if (isZodError(error)) {
      return fail(new AppError("VALIDATION_ERROR", "요청 형식이 올바르지 않습니다.", formatZodIssues(error)));
    }
    console.error("[api] 처리되지 않은 오류:", error);
    return fail(new AppError("INTERNAL_ERROR", `서버 내부 오류가 발생했습니다: ${errorMessage(error)}`));
  }
}

/**
 * 요청 본문을 JSON으로 읽는다. 본문이 JSON이 아니면 VALIDATION_ERROR를 던진다.
 * (request.json()이 던지는 SyntaxError를 사용자 친화적인 메시지로 바꾸기 위함)
 */
export async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new AppError("VALIDATION_ERROR", "요청 본문이 올바른 JSON이 아닙니다.");
  }
}
