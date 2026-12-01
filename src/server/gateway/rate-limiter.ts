/**
 * 분당 요청 수 제한 (설계서 §11.3 GatewayService 1단계)
 * =============================================================================
 * IDE 확장은 Agent 루프를 자체적으로 돌리므로 서버가 반복 횟수를 직접 제어할 수 없다.
 * 대신 API 키(또는 IP)별 분당 요청 수를 제한해 과도한 반복을 간접적으로 막는다.
 *
 * 구현: 최근 60초 안의 요청 시각을 키별로 보관하는 슬라이딩 윈도우.
 * 메모리에만 저장하므로 서버를 재시작하면 초기화된다. (단일 프로세스 운영 기준)
 */
const WINDOW_MS = 60_000;

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * 요청 1건을 기록한다.
   * @returns 허용되면 { allowed: true }, 초과면 다시 시도할 수 있는 시점까지 남은 초
   */
  hit(key: string, limitPerMinute: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const now = this.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
    if (recent.length >= limitPerMinute) {
      this.hits.set(key, recent);
      const retryAfterSec = Math.ceil((WINDOW_MS - (now - recent[0]!)) / 1000);
      return { allowed: false, retryAfterSec };
    }
    recent.push(now);
    this.hits.set(key, recent);
    // 오래된 키가 쌓이지 않도록 가끔 정리
    if (this.hits.size > 1_000) this.cleanup(now);
    return { allowed: true };
  }

  private cleanup(now: number): void {
    for (const [key, times] of this.hits) {
      if (times.every((t) => now - t >= WINDOW_MS)) this.hits.delete(key);
    }
  }
}
