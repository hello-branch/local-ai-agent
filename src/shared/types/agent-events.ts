/**
 * Agent 실행 이벤트 타입 (서버 → 브라우저, SSE)
 * =============================================================================
 * AgentService는 실행 과정을 이벤트 스트림으로 내보낸다.
 * Route Handler가 이 이벤트를 SSE(`event: <type>` / `data: <JSON>`)로 전송하고,
 * 브라우저의 채팅 스토어(Zustand)가 받아서 화면을 갱신한다.
 *
 * 서버와 클라이언트가 같은 타입을 공유하므로, 이벤트 형식이 바뀌면
 * 양쪽에서 타입 오류로 즉시 드러난다.
 */
import type { AgentMode } from "../schemas/agent";

/**
 * 실행 종료 사유 (설계서 §13 runs.stopReason)
 * - completed            : 모델이 최종 답변을 냄
 * - max_iterations       : 반복 횟수 상한 도달
 * - max_total_tokens     : 누적 토큰 상한 도달
 * - max_generated_tokens : 생성 토큰 상한 도달
 * - max_tool_calls       : 전체 Tool 호출 수 상한 도달
 * - timeout              : 실행 시간 상한 도달
 * - loop_detected        : 같은 Tool 호출 반복 감지
 * - invalid_tool_calls   : Tool 인자 오류가 재시도 한도를 넘음
 * - cancelled            : 사용자가 중지함
 * - queue_timeout        : 추론 대기열에서 너무 오래 기다림
 * - error                : 그 밖의 오류 (llama-server 연결 실패 등)
 */
export type StopReason =
  | "completed"
  | "max_iterations"
  | "max_total_tokens"
  | "max_generated_tokens"
  | "max_tool_calls"
  | "timeout"
  | "loop_detected"
  | "invalid_tool_calls"
  | "cancelled"
  | "queue_timeout"
  | "error";

/** 종료 사유의 한국어 설명 (화면 표시용) */
export const STOP_REASON_LABELS: Record<StopReason, string> = {
  completed: "완료",
  max_iterations: "반복 횟수 상한 도달",
  max_total_tokens: "누적 토큰 상한 도달",
  max_generated_tokens: "생성 토큰 상한 도달",
  max_tool_calls: "Tool 호출 수 상한 도달",
  timeout: "실행 시간 상한 도달",
  loop_detected: "같은 작업 반복 감지",
  invalid_tool_calls: "Tool 호출 형식 오류 반복",
  cancelled: "사용자가 중지함",
  queue_timeout: "대기열 대기 시간 초과",
  error: "오류",
};

/** 실행 통계 (실행 중 주기적으로, 그리고 종료 시 전송) */
export interface RunStats {
  /** 지금까지 수행한 반복 횟수 */
  iterations: number;
  /** 실행된 Tool 호출 수 */
  toolCalls: number;
  /** LLM 입력 토큰 합계 */
  promptTokens: number;
  /** LLM 생성 토큰 합계 */
  completionTokens: number;
  /** 입력 + 생성 합계 */
  totalTokens: number;
  /** 실행 시작 후 경과 시간(ms, 대기열 대기 제외) */
  elapsedMs: number;
  /** 대기열에서 기다린 시간 합계(ms) */
  queueWaitMs: number;
  /** 마지막 LLM 호출의 생성 속도(토큰/초). 알 수 없으면 null */
  lastTokensPerSec: number | null;
}

/** 이번 실행에 실제 적용된 상한 (요청값을 설정값으로 clamp한 결과) */
export interface EffectiveLimits {
  maxIterations: number;
  maxToolCallsPerIteration: number;
  maxTotalToolCalls: number;
  maxGeneratedTokens: number;
  maxTotalTokens: number;
  maxWallTimeSec: number;
  maxTokensPerResponse: number;
  temperature: number;
}

/**
 * [Phase 2] 문서 인용 1건 (설계서 §7.3)
 * search_documents가 돌려준 청크마다 실행 안에서 고유한 번호(n)가 붙고,
 * 최종 답변의 [n] 표기는 이 번호를 가리킨다.
 */
export interface Citation {
  /** 인용 번호 ([1], [2] …) */
  n: number;
  chunkId: number;
  documentId: string;
  documentName: string;
  collectionName: string;
  /** 페이지(시트·슬라이드) 범위 */
  pageFrom: number;
  pageTo: number;
  /** 청크 앞부분 (화면 미리보기) */
  preview: string;
  /** OCR로 얻은 텍스트인지 */
  ocr: boolean;
  /** OCR 평균 신뢰도(0~100). OCR이 아니면 null */
  ocrConfidence: number | null;
}

/**
 * [Phase 2] 승인 요청 (설계서 §8.4 승인 UI)
 * 파일 쓰기·패치 적용·쉘 실행처럼 되돌리기 어려운 작업은 사용자가 확인한 뒤에만 실행한다.
 */
export interface ApprovalRequestView {
  approvalId: string;
  toolName: string;
  /** 한 줄 제목 (예: "파일 수정: src/app.ts") */
  title: string;
  /** 표시 형식: diff(변경 내용) / command(명령) / text */
  kind: "diff" | "command" | "text";
  /** 본문 (diff, 명령, 파일 내용 미리보기) */
  detail: string;
  /** 모델이 밝힌 실행 이유 */
  reason: string | null;
  /** 일치한 정책 규칙 ID (쉘) */
  ruleId: string | null;
  /** "이 세션 동안 허용"을 선택할 수 있는지 */
  allowSessionScope: boolean;
  /** 자동 거부까지 남은 시간 계산용 만료 시각(ISO) */
  expiresAt: string;
}

/** 승인 결정 */
export type ApprovalDecision = "approve" | "approve_session" | "deny" | "timeout";

/** Agent 실행 이벤트 (판별 유니온: type 필드로 구분) */
export type AgentEvent =
  /** 실행 시작. 적용된 모델·상한을 알려 준다. */
  | {
      type: "run_started";
      runId: string;
      modelId: string;
      modelName: string;
      mode: AgentMode;
      limits: EffectiveLimits;
    }
  /** 새 반복(LLM 호출) 시작 */
  | { type: "iteration_started"; iteration: number }
  /** 추론 대기열에서 대기 중 (position: 내 앞의 요청 수) */
  | { type: "queued"; position: number }
  /** 모델이 생성 중인 답변 텍스트 조각 (스트리밍) */
  | { type: "assistant_delta"; text: string }
  /** 모델이 Tool 호출을 요청함 */
  | { type: "tool_call"; callId: string; name: string; arguments: unknown }
  /** Tool 실행 결과 */
  | {
      type: "tool_result";
      callId: string;
      name: string;
      ok: boolean;
      /** 화면 표시용 결과(모델에 넘긴 것과 같은 텍스트, 길면 잘림) */
      output: string;
      durationMs: number;
    }
  /** 경고 (반복 감지, 컨텍스트 축소, 호출 수 초과 등) */
  | { type: "warning"; message: string }
  /** [Phase 2] 사용자 승인 요청 (실행 시간 시계는 승인을 기다리는 동안 멈춘다) */
  | { type: "approval_required"; request: ApprovalRequestView }
  /** [Phase 2] 승인 결과 */
  | { type: "approval_resolved"; approvalId: string; decision: ApprovalDecision }
  /** 실행 통계 갱신 */
  | { type: "stats"; stats: RunStats }
  /** 실행 종료 (항상 마지막 이벤트) */
  | {
      type: "run_finished";
      stopReason: StopReason;
      /** 최종 답변 (gracefulStop 요약 포함). 답변이 없으면 빈 문자열 */
      finalAnswer: string;
      /** gracefulStop 요약으로 끝났는지 여부 */
      summarized: boolean;
      stats: RunStats;
      /** stopReason이 error일 때 오류 메시지 */
      errorMessage?: string;
      /** [Phase 2] 최종 답변이 인용한 출처 (답변에 쓰인 번호만) */
      citations: Citation[];
    };

/** 이벤트 type 문자열 목록 */
export type AgentEventType = AgentEvent["type"];
