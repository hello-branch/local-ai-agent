"use client";

/**
 * AssistantMessage – Agent 응답 1턴 표시
 * =============================================================================
 * 구성
 *   1) 진행 상태 (대기열 순번, 반복 n회차)
 *   2) Tool 호출 카드 목록
 *   3) [Phase 2] 승인 요청 카드 (파일 수정 diff, 쉘 명령)
 *   4) 답변 본문 (실행 중에는 생성 중 텍스트, 끝나면 최종 답변)
 *   5) [Phase 2] 출처 목록 (문서 모드 인용)
 *   6) 경고 목록 (반복 감지, 컨텍스트 축소, 잘못된 인용 등)
 *   7) 실행 요약 (종료 사유, 반복·Tool·토큰·시간·속도)
 */
import { Bot, LoaderCircle, TriangleAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { formatDuration, formatNumber } from "@/lib/utils";
import { STOP_REASON_LABELS } from "@/shared/types/agent-events";
import type { AssistantTurn } from "@/stores/chat-store";
import { ApprovalCard } from "./approval-card";
import { CitationList } from "./citation-list";
import { ToolCallCard } from "./tool-call-card";

export function AssistantMessage({ turn }: { turn: AssistantTurn }) {
  const running = turn.status === "running";
  // 끝난 뒤에는 서버가 확정한 최종 답변을, 실행 중에는 스트리밍 텍스트를 보여 준다.
  const body = running ? turn.liveText : turn.finalAnswer || turn.liveText;
  const stopVariant =
    turn.stopReason === "completed" ? "success" : turn.stopReason === "error" ? "destructive" : "warning";

  return (
    <div className="flex gap-3">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
        <Bot className="size-4" aria-hidden />
      </div>
      <div className="min-w-0 flex-1 space-y-2">
        {/* 진행 상태 */}
        {running && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden />
            {turn.queuePosition
              ? `추론 대기열 ${turn.queuePosition}번째에서 기다리는 중…`
              : turn.iteration > 0
                ? `${turn.iteration}번째 단계 진행 중${turn.modelName ? ` · ${turn.modelName}` : ""}`
                : "시작하는 중…"}
          </div>
        )}

        {/* Tool 호출 */}
        {turn.toolCalls.length > 0 && (
          <div className="space-y-1.5">
            {turn.toolCalls.map((call) => (
              <ToolCallCard key={call.callId} call={call} />
            ))}
          </div>
        )}

        {/* 승인 요청 */}
        {turn.approvals.length > 0 && (
          <div className="space-y-1.5">
            {turn.approvals.map((approval) => (
              <ApprovalCard key={approval.approvalId} approval={approval} />
            ))}
          </div>
        )}

        {/* 답변 본문 (마크다운 원문을 줄바꿈 유지해 표시) */}
        {body && (
          <div className="rounded-lg border bg-card px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap">{body}</div>
        )}

        {/* 출처 */}
        {!running && <CitationList citations={turn.citations} />}

        {/* 오류 */}
        {turn.errorMessage && (
          <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {turn.errorMessage}
          </div>
        )}

        {/* 경고 */}
        {turn.warnings.length > 0 && (
          <ul className="space-y-1 text-xs text-muted-foreground">
            {turn.warnings.map((warning, index) => (
              <li key={index} className="flex items-start gap-1.5">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
                {warning}
              </li>
            ))}
          </ul>
        )}

        {/* 실행 요약 */}
        {!running && turn.stopReason && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <Badge variant={stopVariant}>
              {STOP_REASON_LABELS[turn.stopReason]}
              {turn.summarized && " · 요약 응답"}
            </Badge>
            {turn.stats && (
              <>
                <span>단계 {turn.stats.iterations}</span>
                <span>Tool {turn.stats.toolCalls}회</span>
                <span>토큰 {formatNumber(turn.stats.totalTokens)}</span>
                <span>{formatDuration(turn.stats.elapsedMs)}</span>
                {turn.stats.queueWaitMs > 500 && <span>대기 {formatDuration(turn.stats.queueWaitMs)}</span>}
                {turn.stats.lastTokensPerSec !== null && <span>{turn.stats.lastTokensPerSec.toFixed(1)} tok/s</span>}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
