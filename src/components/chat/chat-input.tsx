"use client";

/**
 * ChatInput – 질문 입력란 + 업무 모드 선택 + 보내기/중지 버튼
 * =============================================================================
 * - Enter: 보내기 / Shift+Enter: 줄바꿈
 * - 한글 입력 중(IME 조합 중) Enter는 글자 확정용이므로 보내지 않는다.
 *   (이 처리가 없으면 마지막 글자가 중복 전송되는 문제가 생긴다)
 * - 실행 중에는 보내기 대신 [중지] 버튼을 보여 준다. 중지하면 서버의 LLM 생성·Tool 실행도 즉시 멈춘다.
 * - [Phase 2] 문서 모드에서는 검색할 컬렉션(전체 또는 하나)을 고른다.
 * - 작업 폴더 버튼: 이번 대화에서 Agent·플러그인이 쓸 폴더(경로 제한)를 보여 주고 바꾼다.
 */
import { SendHorizontal, Square, Trash2 } from "lucide-react";
import { useEffect, useState, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { Select, Textarea } from "@/components/ui/form-controls";
import { WorkspacePicker } from "@/components/workspace/workspace-picker";
import { AGENT_MODE_LABELS, agentModeSchema, type AgentMode } from "@/shared/schemas/agent";
import { useChatStore } from "@/stores/chat-store";
import { useDocumentsStore } from "@/stores/documents-store";

export function ChatInput() {
  const { mode, setMode, send, stop, clear, isRunning, turns, collectionIds, setCollectionIds } = useChatStore();
  const { collections, loadCollections } = useDocumentsStore();
  const [text, setText] = useState("");

  // 문서 모드로 바꾸면 컬렉션 목록을 불러온다.
  useEffect(() => {
    if (mode === "docs") void loadCollections();
  }, [mode, loadCollections]);

  const submit = () => {
    if (!text.trim() || isRunning) return;
    void send(text);
    setText("");
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <div className="border-t bg-card">
      <div className="mx-auto flex max-w-3xl flex-col gap-2 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <Select
            aria-label="업무 모드"
            className="h-8 w-auto text-xs"
            value={mode}
            onChange={(e) => setMode(e.target.value as AgentMode)}
            disabled={isRunning}
          >
            {agentModeSchema.options.map((option) => (
              <option key={option} value={option}>
                {AGENT_MODE_LABELS[option]} 모드
              </option>
            ))}
          </Select>
          {mode === "docs" && (
            <Select
              aria-label="검색할 문서 컬렉션"
              className="h-8 w-auto max-w-[45vw] text-xs"
              value={collectionIds[0] ?? ""}
              onChange={(e) => setCollectionIds(e.target.value ? [e.target.value] : [])}
              disabled={isRunning}
            >
              <option value="">전체 컬렉션</option>
              {collections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.documentCount})
                </option>
              ))}
            </Select>
          )}
          <WorkspacePicker />
          <span className="hidden text-xs text-muted-foreground xl:inline">Enter 보내기 · Shift+Enter 줄바꿈</span>
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            onClick={clear}
            disabled={turns.length === 0}
            aria-label="대화 지우기"
          >
            <Trash2 aria-hidden />
            <span className="hidden sm:inline">대화 지우기</span>
          </Button>
        </div>
        <div className="flex items-end gap-2">
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="질문을 입력하세요"
            rows={2}
            maxLength={100_000}
            aria-label="질문 입력"
          />
          {isRunning ? (
            <Button variant="destructive" size="icon" onClick={stop} aria-label="중지">
              <Square aria-hidden />
            </Button>
          ) : (
            <Button size="icon" onClick={submit} disabled={!text.trim()} aria-label="보내기">
              <SendHorizontal aria-hidden />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
