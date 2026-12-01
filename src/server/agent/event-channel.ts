/**
 * AsyncEventChannel – 콜백 기반 생산자와 for-await 소비자를 잇는 비동기 큐
 * =============================================================================
 * Agent 루프는 LLM 스트리밍 콜백(onDelta) 안에서도 이벤트를 내보내야 한다.
 * 그런데 async generator는 콜백 안에서 yield할 수 없으므로,
 *   - 생산자(Agent 루프): channel.push(event)
 *   - 소비자(SSE 응답):  for await (const event of channel)
 * 로 분리한다. 소비자가 느려도 이벤트는 순서대로 버퍼에 쌓였다가 전달된다.
 */
export class AsyncEventChannel<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private closed = false;
  /** 소비자가 다음 항목을 기다리는 중이면 깨울 함수 */
  private notify: (() => void) | null = null;

  /** 이벤트 추가 (닫힌 뒤에는 무시) */
  push(item: T): void {
    if (this.closed) return;
    this.buffer.push(item);
    this.wake();
  }

  /** 더 이상 이벤트가 없음을 알린다. 남은 버퍼는 모두 전달된 뒤 반복이 끝난다. */
  close(): void {
    this.closed = true;
    this.wake();
  }

  private wake(): void {
    const notify = this.notify;
    this.notify = null;
    notify?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    try {
      while (true) {
        if (this.buffer.length > 0) {
          yield this.buffer.shift()!;
          continue;
        }
        if (this.closed) return;
        await new Promise<void>((resolve) => {
          this.notify = resolve;
        });
      }
    } finally {
      // 소비자가 중간에 반복을 그만두면(return() – 예: SSE 연결 끊김) 채널을 닫는다.
      // 그러지 않으면 생산자(Agent 루프)가 실행이 끝날 때까지 아무도 읽지 않는 버퍼에 이벤트를 계속 쌓는다.
      this.closed = true;
      this.buffer.length = 0;
    }
  }
}
