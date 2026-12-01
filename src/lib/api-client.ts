/**
 * 브라우저용 API 클라이언트
 * =============================================================================
 * - fetchApi(): /api/* 의 ApiResponse 형식을 풀어 data만 돌려주고, 실패면 ApiClientError를 던진다.
 *   [Phase 3] 401(로그인 필요)이면 로그인 화면으로 보낸다.
 * - streamAgentRun(): POST /api/agent/run 의 SSE 응답을 읽어 AgentEvent를 하나씩 콜백으로 전달한다.
 */
import type { RunRequest } from "@/shared/schemas/agent";
import { parseSseStream } from "@/shared/sse-parser";
import type { AgentEvent } from "@/shared/types/agent-events";
import type { ApiErrorCode, ApiResponse } from "@/shared/types/api";

/** API 실패 오류 (서버가 준 코드·메시지 보존) */
export class ApiClientError extends Error {
  constructor(
    readonly code: ApiErrorCode | "NETWORK_ERROR",
    message: string,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

/** 응답 본문을 ApiResponse로 해석 (JSON이 아니면 네트워크/서버 오류로 처리) */
async function parseApiResponse<T>(response: Response): Promise<T> {
  let payload: ApiResponse<T>;
  try {
    payload = (await response.json()) as ApiResponse<T>;
  } catch {
    throw new ApiClientError("NETWORK_ERROR", `서버 응답을 해석할 수 없습니다 (HTTP ${response.status}).`);
  }
  if (!payload.success) {
    // [Phase 3] 세션이 끝났으면 로그인 화면으로 이동 (로그인 화면 자체의 실패는 제외)
    if (payload.error.code === "UNAUTHORIZED" && typeof window !== "undefined" && !window.location.pathname.startsWith("/login")) {
      window.location.href = "/login";
    }
    throw new ApiClientError(payload.error.code, payload.error.message);
  }
  return payload.data;
}

/** /api/* 호출 */
export async function fetchApi<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
      cache: "no-store",
    });
  } catch {
    throw new ApiClientError("NETWORK_ERROR", "서버에 연결할 수 없습니다. 앱 서버가 실행 중인지 확인하세요.");
  }
  return parseApiResponse<T>(response);
}

/**
 * Agent 실행 스트림 읽기
 * @param body    요청 본문
 * @param signal  중지 버튼용 중단 신호 (abort하면 연결이 끊기고 서버도 실행을 멈춘다)
 * @param onEvent 이벤트 수신 콜백
 */
export async function streamAgentRun(
  body: RunRequest,
  signal: AbortSignal,
  onEvent: (event: AgentEvent) => void,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch("/api/agent/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (signal.aborted) return; // 사용자가 중지함
    throw new ApiClientError("NETWORK_ERROR", `서버에 연결할 수 없습니다: ${(error as Error).message}`);
  }

  // 검증 오류 등은 SSE가 아니라 일반 JSON 오류로 온다.
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream") || !response.body) {
    await parseApiResponse<never>(response);
    return;
  }

  try {
    for await (const message of parseSseStream(response.body)) {
      if (!message.data) continue;
      onEvent(JSON.parse(message.data) as AgentEvent);
    }
  } catch (error) {
    if (signal.aborted) return;
    throw new ApiClientError("NETWORK_ERROR", `스트림이 끊어졌습니다: ${(error as Error).message}`);
  }
}
