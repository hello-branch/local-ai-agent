/**
 * LoopDetector – 같은 Tool 호출 반복 감지 (설계서 §5.2-4)
 * =============================================================================
 * 작은 모델은 결과를 받고도 같은 Tool을 같은 인자로 계속 부르는 경우가 있다.
 * 연속으로 같은 호출이 이어지면
 *   - threshold번째: 실행하지 않고 경고를 돌려준다 ("warn")
 *   - 그 다음에도 반복: 실행을 종료한다 ("stop")
 *
 * 연속이 아니어도 A,B,A,B… 처럼 번갈아 반복하는 경우가 있으므로,
 * 최근 호출 창(threshold × 4건) 안에 같은 호출이 여러 번 나오면 함께 감지한다.
 *   - 창 안에서 threshold + 1번째: 경고 ("warn")
 *   - 그 이상: 실행 종료 ("stop")
 * (같은 파일을 두어 번 다시 읽는 정상 동작까지 막지 않도록 연속 반복보다 1회 여유를 둔다.)
 *
 * "같은 인자" 판단은 JSON 키 순서와 공백 차이를 무시하도록 정규화해서 비교한다.
 * 예) {"a":1,"b":2} 와 { "b": 2, "a": 1 } 은 같은 호출
 */

/** JSON 값을 키 순서가 정렬된 문자열로 변환 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** 인자 문자열을 정규화 (JSON이 아니면 앞뒤 공백만 제거) */
function normalizeArgs(rawArgs: string): string {
  try {
    return canonicalJson(JSON.parse(rawArgs));
  } catch {
    return rawArgs.trim();
  }
}

export type LoopVerdict = "ok" | "warn" | "stop";

export class LoopDetector {
  private lastKey: string | null = null;
  private repeatCount = 0;
  /** 최근 호출 키 (오래된 것부터) */
  private readonly recent: string[] = [];
  private readonly windowSize: number;

  /** @param threshold 경고를 시작하는 연속 반복 횟수 (예: 3이면 3번째 같은 호출에서 경고) */
  constructor(private readonly threshold: number) {
    this.windowSize = Math.max(threshold * 4, 8);
  }

  /** 호출 1건을 기록하고 판정을 돌려준다. */
  record(toolName: string, rawArgs: string): LoopVerdict {
    const key = `${toolName}\u0000${normalizeArgs(rawArgs)}`;
    if (key === this.lastKey) {
      this.repeatCount += 1;
    } else {
      this.lastKey = key;
      this.repeatCount = 1;
    }
    this.recent.push(key);
    if (this.recent.length > this.windowSize) this.recent.shift();

    // (1) 연속 반복 (기존 동작)
    if (this.repeatCount > this.threshold) return "stop";
    if (this.repeatCount === this.threshold) return "warn";

    // (2) 번갈아 반복: 최근 창 안의 같은 호출 수
    const windowCount = this.recent.filter((k) => k === key).length;
    if (windowCount > this.threshold + 1) return "stop";
    if (windowCount === this.threshold + 1) return "warn";
    return "ok";
  }
}
