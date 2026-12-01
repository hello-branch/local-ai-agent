/**
 * SSE(Server-Sent Events) 응답 도우미
 * =============================================================================
 * 서버 → 클라이언트 단방향 스트리밍에 사용한다.
 * - 웹 UI: Agent 실행 이벤트(/api/agent/run)
 * - IDE  : OpenAI 호환 스트리밍(/v1/chat/completions, stream=true)
 *
 * SSE 형식
 *   event: <이벤트 이름>     ← 생략 가능 (OpenAI 형식은 생략)
 *   data: <JSON 한 줄>
 *   (빈 줄로 이벤트 구분)
 *
 *   : <주석>                ← 연결 유지용 keep-alive. 클라이언트는 무시한다.
 */

/** SSE 응답에 공통으로 붙이는 헤더 */
export const SSE_HEADERS: HeadersInit = {
  "Content-Type": "text/event-stream; charset=utf-8",
  // 중간 프록시·브라우저가 응답을 캐시하거나 모아서 보내지 않도록 한다.
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  // Nginx 등 리버스 프록시의 버퍼링 비활성화 (사내 프록시를 거치는 경우 대비)
  "X-Accel-Buffering": "no",
};

const encoder = new TextEncoder();

/** 이름 있는 이벤트 1건을 SSE 바이트로 변환 */
export function encodeSseEvent(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** 이름 없는 data 이벤트 (OpenAI 스트리밍 형식) */
export function encodeSseData(data: unknown): Uint8Array {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  return encoder.encode(`data: ${payload}\n\n`);
}

/** keep-alive 주석 라인 */
export function encodeSseComment(comment: string): Uint8Array {
  return encoder.encode(`: ${comment}\n\n`);
}

/**
 * AsyncIterable(이벤트 생성기)을 SSE ReadableStream으로 바꾼다.
 *
 * @param source   이벤트를 차례로 내보내는 비동기 반복자
 * @param encode   이벤트 1건을 바이트로 바꾸는 함수
 * @param onCancel 클라이언트가 연결을 끊었을 때 호출 (실행 중단 처리)
 * @param keepAliveMs 이 간격으로 keep-alive 주석을 보낸다 (긴 대기 중 연결 끊김 방지)
 */
export function iterableToSseStream<T>(
  source: AsyncIterable<T>,
  encode: (item: T) => Uint8Array,
  onCancel: () => void,
  keepAliveMs = 15_000,
): ReadableStream<Uint8Array> {
  let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      // 오랫동안 이벤트가 없어도 연결이 유지되도록 주기적으로 주석을 보낸다.
      keepAliveTimer = setInterval(() => {
        if (!closed) controller.enqueue(encodeSseComment("keep-alive"));
      }, keepAliveMs);

      try {
        for await (const item of source) {
          if (closed) break;
          controller.enqueue(encode(item));
        }
      } catch (error) {
        // 생성기 내부에서 처리하지 못한 오류는 서버 로그에 남기고 스트림을 닫는다.
        console.error("[sse] 스트림 생성 중 오류:", error);
      } finally {
        if (keepAliveTimer) clearInterval(keepAliveTimer);
        if (!closed) {
          closed = true;
          controller.close();
        }
      }
    },
    cancel() {
      // 브라우저 탭 닫기, 중지 버튼, IDE 요청 취소 등으로 연결이 끊긴 경우
      closed = true;
      if (keepAliveTimer) clearInterval(keepAliveTimer);
      onCancel();
    },
  });
}
