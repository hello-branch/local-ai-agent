/**
 * SSE(Server-Sent Events) 스트림 파서 (서버·브라우저 공용)
 * =============================================================================
 * fetch() 응답 본문(ReadableStream<Uint8Array>)을 읽어 SSE 이벤트 단위로 돌려준다.
 *
 * 사용처
 *   - 서버: llama-server의 스트리밍 응답(/v1/chat/completions, stream=true) 읽기
 *   - 브라우저: /api/agent/run 의 Agent 이벤트 읽기
 *   (브라우저 기본 EventSource는 GET만 지원해 POST 본문을 보낼 수 없으므로 직접 파싱한다.)
 *
 * SSE 규칙 요약
 *   - 이벤트는 빈 줄로 구분된다.
 *   - "event: 이름" / "data: 내용" 줄로 구성된다. data 줄이 여러 개면 줄바꿈으로 합친다.
 *   - ":"로 시작하는 줄은 주석(keep-alive)이므로 무시한다.
 *   - 줄바꿈은 \n, \r\n 모두 허용한다.
 */

export interface SseMessage {
  /** event 필드 (없으면 null) */
  event: string | null;
  /** data 필드 (여러 줄이면 \n으로 합침) */
  data: string;
}

/**
 * 바이트 스트림을 SSE 메시지 단위로 파싱하는 비동기 생성기.
 * 네트워크 청크 경계가 이벤트 중간에서 끊겨도 버퍼에 모았다가 완성된 이벤트만 내보낸다.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseMessage, void, undefined> {
  const reader = body.getReader();
  // stream: true 옵션으로 멀티바이트 문자(한글 등)가 청크 경계에서 깨지지 않게 디코딩한다.
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  // 현재 조립 중인 이벤트
  let eventName: string | null = null;
  let dataLines: string[] = [];

  /** 한 줄을 처리하고, 이벤트가 완성되면 반환한다. */
  const processLine = (line: string): SseMessage | null => {
    if (line === "") {
      // 빈 줄 = 이벤트 경계
      if (dataLines.length === 0) {
        eventName = null;
        return null;
      }
      const message: SseMessage = { event: eventName, data: dataLines.join("\n") };
      eventName = null;
      dataLines = [];
      return message;
    }
    if (line.startsWith(":")) return null; // 주석(keep-alive)

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    // "data: 값"처럼 콜론 뒤 공백 1개는 구분자이므로 제거한다.
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") eventName = value;
    else if (field === "data") dataLines.push(value);
    // id, retry 필드는 이 프로젝트에서 사용하지 않는다.
    return null;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // 완성된 줄만 처리하고, 마지막 미완성 줄은 버퍼에 남긴다.
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
        let line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        const message = processLine(line);
        if (message) yield message;
      }
    }
    // 스트림 끝: 남은 데이터 처리 (마지막 이벤트 뒤에 빈 줄이 없는 경우 대비)
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const message = processLine(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      if (message) yield message;
    }
    const tail = processLine("");
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}
