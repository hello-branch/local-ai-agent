/**
 * 애플리케이션 오류 클래스
 * =============================================================================
 * 서비스 계층에서 "예상 가능한 실패"(검증 실패, 런타임 미준비, 정책 위반 등)는
 * AppError로 던진다. Controller가 이를 잡아 ApiResponse 실패 형식과 HTTP 상태 코드로 바꾼다.
 *
 * 예상하지 못한 오류(일반 Error)는 INTERNAL_ERROR(500)로 처리하고,
 * 내부 정보(스택 등)는 응답에 넣지 않고 서버 로그에만 남긴다.
 */
import { ZodError } from "zod";
import type { ApiErrorCode } from "@/shared/types/api";

/** 오류 코드별 HTTP 상태 코드 */
const STATUS_BY_CODE: Record<ApiErrorCode, number> = {
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  POLICY_VIOLATION: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  UPSTREAM_ERROR: 502,
  RUNTIME_UNAVAILABLE: 503,
  QUEUE_TIMEOUT: 503,
};

export class AppError extends Error {
  /** 클라이언트 분기용 오류 코드 */
  readonly code: ApiErrorCode;
  /** HTTP 상태 코드 */
  readonly status: number;
  /** 추가 정보 (검증 오류 목록 등) */
  readonly details?: unknown;

  constructor(code: ApiErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.details = details;
  }
}

/**
 * 값이 AppError인지 확인하는 타입 가드
 *
 * instanceof만으로 판단하지 않는 이유:
 * Next.js는 Route Handler마다 서버 코드를 따로 번들링하므로 errors.ts 모듈이 경로별로 여러 벌 생긴다.
 * 서비스 컨테이너는 globalThis에 하나만 있어서, 다른 경로 번들에서 만든 AppError 객체가
 * 지금 경로의 AppError 클래스와 달라 instanceof가 false가 될 수 있다.
 * 그래서 이름(name)과 필드 모양으로도 확인한다.
 */
export function isAppError(value: unknown): value is AppError {
  if (value instanceof AppError) return true;
  return (
    value instanceof Error &&
    value.name === "AppError" &&
    typeof (value as Partial<AppError>).code === "string" &&
    typeof (value as Partial<AppError>).status === "number"
  );
}

/** ZodError 판별 (isAppError와 같은 이유로 이름·필드 모양도 확인) */
export function isZodError(value: unknown): value is ZodError {
  if (value instanceof ZodError) return true;
  return value instanceof Error && value.name === "ZodError" && Array.isArray((value as Partial<ZodError>).issues);
}

/**
 * 알 수 없는 오류 값에서 사람이 읽을 수 있는 메시지를 꺼낸다.
 * (catch 블록의 오류는 타입이 unknown이므로 안전하게 문자열로 변환)
 */
export function errorMessage(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * AbortSignal에 의해 중단된 오류인지 확인한다.
 * fetch·타이머 등은 중단 시 name이 "AbortError" 또는 "TimeoutError"인 오류를 던진다.
 */
export function isAbortError(value: unknown): boolean {
  return value instanceof Error && (value.name === "AbortError" || value.name === "TimeoutError");
}
