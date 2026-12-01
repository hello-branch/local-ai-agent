"use client";

/**
 * MessageList – 대화 목록
 * =============================================================================
 * 새 내용이 생기면 맨 아래로 자동 스크롤한다.
 * 단, 사용자가 위로 스크롤해 이전 내용을 보고 있으면 방해하지 않는다.
 */
import { User } from "lucide-react";
import { useEffect, useRef } from "react";
import { AGENT_MODE_LABELS } from "@/shared/schemas/agent";
import type { ChatTurn } from "@/stores/chat-store";
import { AssistantMessage } from "./assistant-message";
import { EmptyState } from "./empty-state";

export function MessageList({ turns }: { turns: ChatTurn[] }) {
  const containerRef = useRef<HTMLDivElement>(null);
  /** 사용자가 맨 아래 근처를 보고 있는지 */
  const stickToBottom = useRef(true);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  useEffect(() => {
    const el = containerRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [turns]);

  return (
    <div ref={containerRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-6 px-4 py-6">
        {turns.length === 0 && <EmptyState />}
        {turns.map((turn) =>
          turn.role === "user" ? (
            <div key={turn.id} className="flex justify-end gap-3">
              <div className="max-w-[85%] space-y-1">
                <div className="text-right text-xs text-muted-foreground">{AGENT_MODE_LABELS[turn.mode]} 모드</div>
                <div className="rounded-lg bg-primary px-4 py-2.5 text-sm whitespace-pre-wrap text-primary-foreground">
                  {turn.text}
                </div>
              </div>
              <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted">
                <User className="size-4" aria-hidden />
              </div>
            </div>
          ) : (
            <AssistantMessage key={turn.id} turn={turn} />
          ),
        )}
      </div>
    </div>
  );
}
