/**
 * RegexWorkerMatcher – 모델이 준 정규식을 별도 스레드에서 검사 (ReDoS 방어)
 * =============================================================================
 * search_code의 정규식은 모델이 만든다. `(a+)+$` 같은 패턴은 긴 줄에서 지수 시간 역추적(ReDoS)을 일으키는데,
 * RegExp.test()는 동기 코드라 메인 이벤트 루프에서 돌리면 ToolService의 Promise.race 타임아웃으로도 끊을 수 없다.
 * → 서버 전체(모든 사용자의 요청)가 멈춘다.
 *
 * 그래서 검색 1회마다 worker_threads Worker를 하나 띄워 그 안에서만 정규식을 실행하고,
 * 시간 초과·중단 신호가 오면 worker.terminate()로 강제 종료한다. (V8 isolate가 따로라 확실히 끊긴다)
 *
 * Worker 코드는 별도 파일 대신 eval: true 인라인 소스로 넘긴다.
 * Next.js 번들링 시 worker 파일 경로가 바뀌거나 빠지는 문제를 피하기 위해서다.
 */
import { Worker } from "node:worker_threads";
import { ToolError } from "../tool-error";

/** Worker 안에서 실행되는 코드 (CommonJS 스크립트) */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const pattern = new RegExp(workerData.source, workerData.flags);
parentPort.on("message", (message) => {
  const matches = [];
  const lines = message.lines;
  for (let i = 0; i < lines.length && matches.length < message.limit; i += 1) {
    if (pattern.test(lines[i])) matches.push(i);
  }
  parentPort.postMessage(matches);
});
`;

/** 시간 초과 시 모델에게 돌려줄 오류 */
function regexTimeoutError(): ToolError {
  return new ToolError(
    "TIMEOUT",
    "정규식 검사가 시간 안에 끝나지 않았습니다. 중첩된 반복(예: (a+)+) 같은 과도한 역추적 패턴을 피하고, 더 단순한 정규식이나 일반 문자열 검색(isRegex: false)을 사용하세요.",
  );
}

export class RegexWorkerMatcher {
  private readonly worker: Worker;
  private terminated = false;

  /**
   * @param source   정규식 소스 (메인 스레드에서 문법 검사를 마친 것)
   * @param flags    정규식 플래그 ("g"·"y"는 lastIndex 상태가 생기므로 넘기지 않는다)
   * @param deadline 검색 전체 마감 시각 (Date.now() 기준 ms)
   * @param signal   중단 신호 (사용자 중지·Tool 타임아웃)
   */
  constructor(
    source: string,
    flags: string,
    private readonly deadline: number,
    private readonly signal: AbortSignal,
  ) {
    this.worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { source, flags } });
    // 검사 대기 중이 아닐 때 Worker가 프로세스 종료를 막지 않게 한다.
    this.worker.unref();
  }

  /**
   * 줄 목록에서 일치하는 줄의 인덱스를 돌려준다. (최대 limit개)
   * 마감 시각을 넘기면 Worker를 죽이고 TIMEOUT ToolError를, 중단 신호가 오면 signal.reason을 던진다.
   */
  match(lines: string[], limit: number): Promise<number[]> {
    if (this.terminated) return Promise.reject(regexTimeoutError());
    if (this.signal.aborted) {
      this.dispose();
      return Promise.reject(this.signal.reason);
    }
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) {
      this.dispose();
      return Promise.reject(regexTimeoutError());
    }

    return new Promise<number[]>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.worker.off("message", onMessage);
        this.worker.off("error", onError);
        this.worker.off("exit", onExit);
        this.signal.removeEventListener("abort", onAbort);
      };
      const fail = (error: unknown) => {
        cleanup();
        this.dispose();
        reject(error);
      };
      const onMessage = (matches: number[]) => {
        cleanup();
        resolve(matches);
      };
      const onError = (error: Error) =>
        fail(new ToolError("EXECUTION_ERROR", `정규식 검사 중 오류가 발생했습니다: ${error.message}`));
      const onExit = () => fail(new ToolError("EXECUTION_ERROR", "정규식 검사 작업이 예기치 않게 종료되었습니다."));
      const onAbort = () => fail(this.signal.reason);
      const timer = setTimeout(() => fail(regexTimeoutError()), remaining);

      this.worker.on("message", onMessage);
      this.worker.on("error", onError);
      this.worker.on("exit", onExit);
      this.signal.addEventListener("abort", onAbort, { once: true });
      this.worker.postMessage({ lines, limit });
    });
  }

  /** Worker 강제 종료 (여러 번 불러도 안전) */
  dispose(): void {
    if (this.terminated) return;
    this.terminated = true;
    // terminate()의 Promise 실패는 무시한다. (이미 종료된 경우 등)
    this.worker.terminate().catch(() => undefined);
  }
}
