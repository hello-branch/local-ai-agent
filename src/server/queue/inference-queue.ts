/**
 * InferenceQueue – 추론 대기열 (설계서 §3.1)
 * =============================================================================
 * llama-server는 슬롯 수(--parallel)만큼만 동시에 생성할 수 있다.
 * 웹 UI와 IDE 요청이 같은 대기열에서 순서를 기다린다.
 *
 * 배정 규칙 [Phase 3]
 *   1) 우선순위: interactive(채팅·IDE·Agent) > background(벤치마크·[Phase 4] 평가·VLM 보정)
 *   2) 같은 우선순위 안에서는 "가장 오래전에 배정받은 사용자"부터 (사용자별 라운드로빈)
 *      → 한 사용자가 요청을 연달아 보내도 다른 사용자가 계속 밀리지 않는다.
 *      Agent 실행은 반복(LLM 호출)마다 슬롯을 반납하고 다시 줄을 서므로, 긴 실행도 다른 사용자와 번갈아 처리된다.
 *   3) 같은 사용자 안에서는 먼저 온 순서(FIFO)
 *
 *   - 대기 중 중단 신호(사용자 중지)가 오면 대기열에서 빠진다.
 *   - maxWaitMs를 넘기면 QUEUE_TIMEOUT 오류로 실패한다.
 *   - 슬롯 번호를 함께 돌려주어 llama-server의 id_slot으로 쓰게 한다(KV 캐시 재사용).
 */
import { AppError } from "../errors";

/** 요청 우선순위 */
export type QueuePriority = "interactive" | "background";
const PRIORITY_RANK: Record<QueuePriority, number> = { interactive: 0, background: 1 };

/** 획득한 슬롯 */
export interface QueueTicket {
  /** 슬롯 번호 (0부터 시작) */
  slotId: number;
  /** 대기열에서 기다린 시간(ms) */
  waitedMs: number;
  /** 슬롯 반납. 여러 번 호출해도 한 번만 처리된다. */
  release: () => void;
}

/** 대기 중인 요청 */
interface Waiter {
  resolve: (ticket: QueueTicket) => void;
  enqueuedAt: number;
  userKey: string;
  priority: QueuePriority;
  cleanup: () => void;
}

/** acquire 옵션 */
export interface AcquireOptions {
  /** 공정성 계산용 사용자 ID (없으면 익명 하나로 취급) */
  userId?: string | null;
  priority?: QueuePriority;
}

export class InferenceQueue {
  /** 비어 있는 슬롯 번호 목록 */
  private freeSlots: number[];
  private readonly waiters: Waiter[] = [];
  private capacity: number;
  /** 사용자별 마지막 배정 시각 (라운드로빈) */
  private readonly lastServed = new Map<string, number>();
  /** 배정 순번 (같은 ms에 여러 번 배정돼도 순서가 구분되도록) */
  private serveCounter = 0;
  /** [Phase 4] 마지막으로 슬롯을 배정하거나 반납한 시각 (유휴 시간 계산) */
  private lastActivityAt = Date.now();

  constructor(capacity: number) {
    this.capacity = Math.max(1, capacity);
    this.freeSlots = Array.from({ length: this.capacity }, (_, i) => i);
  }

  /** 현재 상태 (화면 표시용) */
  /**
   * [Phase 4] 대기열이 비어 있던 시간(ms). 실행 중이거나 기다리는 요청이 있으면 0.
   * VLM 보정 같은 백그라운드 작업이 "채팅이 한가할 때"만 시작하도록 판단하는 데 쓴다.
   */
  idleMs(): number {
    if (this.freeSlots.length < this.capacity || this.waiters.length > 0) return 0;
    return Date.now() - this.lastActivityAt;
  }

  get stats(): { running: number; waiting: number; capacity: number; waitingUsers: number } {
    return {
      running: this.capacity - this.freeSlots.length,
      waiting: this.waiters.length,
      capacity: this.capacity,
      waitingUsers: new Set(this.waiters.map((w) => w.userKey)).size,
    };
  }

  /**
   * 슬롯 수를 바꾼다. (모델 재시작 시 --parallel 값이 바뀌는 경우)
   * 실행 중인 작업이 없을 때만 호출해야 한다.
   */
  resize(capacity: number): void {
    if (this.stats.running > 0) {
      throw new AppError("CONFLICT", "실행 중인 추론이 있어 슬롯 수를 바꿀 수 없습니다.");
    }
    this.capacity = Math.max(1, capacity);
    this.freeSlots = Array.from({ length: this.capacity }, (_, i) => i);
    this.drain();
  }

  /**
   * 슬롯을 얻을 때까지 기다린다.
   * @param signal     중단 신호 (대기 중 중지하면 AbortError로 실패)
   * @param maxWaitMs  최대 대기 시간
   * @param onPosition 대기 순번이 정해졌을 때 호출 (0이면 바로 실행)
   */
  acquire(
    signal: AbortSignal,
    maxWaitMs: number,
    onPosition?: (position: number) => void,
    options: AcquireOptions = {},
  ): Promise<QueueTicket> {
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("중단됨", "AbortError"));
    }
    const userKey = options.userId ?? "anonymous";
    const priority = options.priority ?? "interactive";
    const enqueuedAt = Date.now();

    // 빈 슬롯이 있고 기다리는 요청이 없으면 바로 배정
    if (this.freeSlots.length > 0 && this.waiters.length === 0) {
      onPosition?.(0);
      return Promise.resolve(this.createTicket(this.freeSlots.shift()!, enqueuedAt, userKey));
    }

    return new Promise<QueueTicket>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeWaiter(waiter);
        reject(new AppError("QUEUE_TIMEOUT", `추론 대기열에서 ${Math.round(maxWaitMs / 1000)}초 이상 기다려 요청을 취소했습니다.`));
      }, maxWaitMs);

      const onAbort = () => {
        this.removeWaiter(waiter);
        reject(signal.reason ?? new DOMException("중단됨", "AbortError"));
      };

      const waiter: Waiter = {
        resolve,
        enqueuedAt,
        userKey,
        priority,
        cleanup: () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
        },
      };

      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
      onPosition?.(this.positionOf(waiter));
      this.drain();
    });
  }

  /** 대기 순번 (내 앞에 배정될 요청 수 + 1) */
  private positionOf(target: Waiter): number {
    const ordered = [...this.waiters].sort((a, b) => this.compare(a, b));
    return ordered.indexOf(target) + 1;
  }

  /** 배정 순서 비교: 우선순위 → 사용자 마지막 배정 시각 → 도착 순서 */
  private compare(a: Waiter, b: Waiter): number {
    return (
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
      (this.lastServed.get(a.userKey) ?? -1) - (this.lastServed.get(b.userKey) ?? -1) ||
      a.enqueuedAt - b.enqueuedAt
    );
  }

  /** 슬롯 반납 객체 생성 */
  private createTicket(slotId: number, enqueuedAt: number, userKey: string): QueueTicket {
    this.serveCounter += 1;
    this.lastActivityAt = Date.now();
    this.lastServed.set(userKey, this.serveCounter);
    let released = false;
    return {
      slotId,
      waitedMs: Date.now() - enqueuedAt,
      release: () => {
        if (released) return; // 중복 반납 방지
        released = true;
        this.lastActivityAt = Date.now();
        this.freeSlots.push(slotId);
        this.drain();
      },
    };
  }

  /** 빈 슬롯을 규칙에 따라 대기자에게 배정 */
  private drain(): void {
    while (this.freeSlots.length > 0 && this.waiters.length > 0) {
      let best = 0;
      for (let i = 1; i < this.waiters.length; i += 1) {
        if (this.compare(this.waiters[i]!, this.waiters[best]!) < 0) best = i;
      }
      const [waiter] = this.waiters.splice(best, 1);
      waiter!.cleanup();
      waiter!.resolve(this.createTicket(this.freeSlots.shift()!, waiter!.enqueuedAt, waiter!.userKey));
    }
  }

  private removeWaiter(waiter: Waiter): void {
    const index = this.waiters.indexOf(waiter);
    if (index !== -1) this.waiters.splice(index, 1);
    waiter.cleanup();
  }
}
