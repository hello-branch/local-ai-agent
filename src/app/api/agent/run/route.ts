/**
 * POST /api/agent/run – Agent 실행 (SSE 스트리밍)
 * =============================================================================
 * Controller 계층: 요청 검증 → AgentService 호출 → 이벤트를 SSE로 전송.
 *
 * 요청 본문 (RunRequest, src/shared/schemas/agent.ts)
 *   { "messages": [{ "role": "user", "content": "..." }], "mode": "data", "limits": { "maxIterations": 5 } }
 *
 * 응답: text/event-stream
 *   event: run_started / iteration_started / assistant_delta / tool_call / tool_result / stats / warning / run_finished
 *   data: { ...AgentEvent }
 *
 * 브라우저가 연결을 끊으면(중지 버튼, 탭 닫기) 실행 중인 LLM 생성과 Tool 실행을 즉시 중단한다.
 * [Phase 3] 로그인 사용자로 실행한다(작업 폴더·컬렉션 권한·대기열 공정성·일일 한도).
 */
import { runRequestSchema } from "@/shared/schemas/agent";
import type { AgentEvent } from "@/shared/types/agent-events";
import { getContainer } from "@/server/container";
import { handleRoute, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";
import { encodeSseEvent, iterableToSseStream, SSE_HEADERS } from "@/server/http/sse";
import { USER_CANCEL_REASON } from "@/server/services/agent-service";

// child_process, 파일 시스템, 네이티브 모듈을 쓰므로 Node.js 런타임에서 실행한다.
export const runtime = "nodejs";
// 요청마다 실행되어야 하므로 정적 최적화(캐시)를 끈다.
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    // 0) 로그인 사용자 확인
    const { user } = requireUser(request);
    // 1) 입력 검증 (실패 시 handleRoute가 400 VALIDATION_ERROR로 변환)
    const body = runRequestSchema.parse(await readJsonBody(request));

    // 2) 사용자 중지 신호: SSE 연결이 끊기거나 요청이 취소되면 중단
    const userAbort = new AbortController();
    request.signal.addEventListener("abort", () => userAbort.abort(USER_CANCEL_REASON), { once: true });

    // 3) 실행 및 SSE 응답
    const events = getContainer().agentService.run(body, userAbort.signal, { user });
    const stream = iterableToSseStream<AgentEvent>(
      events,
      (event) => encodeSseEvent(event.type, event),
      () => userAbort.abort(USER_CANCEL_REASON),
    );
    return new Response(stream, { headers: SSE_HEADERS });
  });
}
