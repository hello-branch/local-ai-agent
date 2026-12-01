/**
 * ApprovalService – 사용자 승인 대기·결정 관리 (설계서 §8.4 승인 UI)
 * =============================================================================
 * 파일 쓰기·패치 적용·쉘 실행처럼 되돌리기 어려운 작업은 사용자가 확인해야 실행된다.
 *
 * 흐름
 *   1) Agent가 request()로 승인 요청 → 화면에 approval_required 이벤트 전송
 *   2) 사용자가 [이번만 허용] / [이 세션 동안 허용] / [거부] 클릭 → POST /api/agent/approvals → resolve()
 *   3) 응답이 없으면 approval.timeoutSec 후 자동 거부(timeout), 실행이 중지되면 거부
 *
 * "이 세션 동안 허용"은 같은 채팅 세션(sessionId)에서 같은 작업(grantKey)을 다시 묻지 않게 한다.
 * 세션 허용 목록은 메모리에만 있어 서버를 재시작하면 사라진다(안전한 쪽으로 기본값).
 *
 * [Phase 3] 승인 요청은 실행한 사용자에게 묶인다. 다른 사용자(관리자 포함)는 결정할 수 없다.
 */
import { randomUUID } from "node:crypto";
import type { ApprovalDecision, ApprovalRequestView } from "@/shared/types/agent-events";
import { AppError } from "../errors";

interface Pending {
  resolve: (decision: ApprovalDecision) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
  sessionId: string | null;
  grantKey: string | null;
  /** [Phase 3] 승인 요청을 받은 사용자 (실행한 사용자) */
  userId: string | null;
}

/** 세션 허용 목록 최대 세션 수 (오래된 것부터 지움) */
const MAX_SESSIONS = 200;

export class ApprovalService {
  private readonly pending = new Map<string, Pending>();
  private readonly grants = new Map<string, Set<string>>();

  /** 세션에서 이미 허용한 작업인지 */
  hasGrant(sessionId: string | null, grantKey: string | null): boolean {
    if (!sessionId || !grantKey) return false;
    return this.grants.get(sessionId)?.has(grantKey) ?? false;
  }

  private addGrant(sessionId: string, grantKey: string): void {
    const set = this.grants.get(sessionId) ?? new Set<string>();
    set.add(grantKey);
    this.grants.delete(sessionId); // 최근 사용 순서 유지를 위해 다시 넣는다.
    this.grants.set(sessionId, set);
    while (this.grants.size > MAX_SESSIONS) {
      const oldest = this.grants.keys().next().value;
      if (oldest === undefined) break;
      this.grants.delete(oldest);
    }
  }

  /** 대기 중인 승인 수 (상태 표시용) */
  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * 승인 요청. 사용자가 결정할 때까지 기다린다.
   * @param view      화면에 보낼 내용 (approvalId·expiresAt은 여기서 채움)
   * @param onRequest 요청이 만들어지면 호출 (SSE 이벤트 전송)
   */
  request(
    view: Omit<ApprovalRequestView, "approvalId" | "expiresAt">,
    options: {
      sessionId: string | null;
      grantKey: string | null;
      /** [Phase 3] 결정할 수 있는 사용자 */
      userId?: string | null;
      timeoutSec: number;
      signal: AbortSignal;
      onRequest: (view: ApprovalRequestView) => void;
    },
  ): Promise<ApprovalDecision> {
    if (options.signal.aborted) return Promise.resolve("deny");

    const approvalId = randomUUID();
    const expiresAt = new Date(Date.now() + options.timeoutSec * 1_000).toISOString();

    return new Promise<ApprovalDecision>((resolve) => {
      const finish = (decision: ApprovalDecision) => {
        const entry = this.pending.get(approvalId);
        if (!entry) return;
        entry.cleanup();
        this.pending.delete(approvalId);
        if (decision === "approve_session" && entry.sessionId && entry.grantKey) {
          this.addGrant(entry.sessionId, entry.grantKey);
        }
        resolve(decision);
      };

      const onAbort = () => finish("deny");
      const timer = setTimeout(() => finish("timeout"), options.timeoutSec * 1_000);
      options.signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(approvalId, {
        resolve,
        timer,
        cleanup: () => {
          clearTimeout(timer);
          options.signal.removeEventListener("abort", onAbort);
        },
        sessionId: options.sessionId,
        grantKey: options.grantKey,
        userId: options.userId ?? null,
      });
      options.onRequest({ ...view, approvalId, expiresAt });
    });
  }

  /** 사용자 결정 반영 (POST /api/agent/approvals) */
  resolve(approvalId: string, decision: "approve" | "approve_session" | "deny", userId: string | null = null): void {
    const entry = this.pending.get(approvalId);
    // 다른 사용자의 승인 요청은 없는 것처럼 처리한다(존재 여부도 숨김).
    if (!entry || (entry.userId !== null && userId !== null && entry.userId !== userId)) {
      throw new AppError("NOT_FOUND", "승인 요청을 찾을 수 없습니다(이미 처리되었거나 시간이 지났습니다).");
    }
    entry.cleanup();
    this.pending.delete(approvalId);
    if (decision === "approve_session" && entry.sessionId && entry.grantKey) {
      this.addGrant(entry.sessionId, entry.grantKey);
    }
    entry.resolve(decision);
  }
}
