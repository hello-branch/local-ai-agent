"use client";

/**
 * ChatView – 메인 화면 (상태바 + 대화 + 입력)
 * =============================================================================
 * 레이아웃
 *   ┌──────────── RuntimeBar ────────────┐
 *   │ 대화 목록 (스크롤)                   │
 *   │                                     │
 *   │ 입력란 (작업 폴더 📁 선택 포함)        │
 *   └─────────────────────────────────────┘
 * 실행 제한·작업 폴더 상세·쉘 정책 시뮬레이터는 관리 → 채팅 설정(/admin/chat-settings)에 있다.
 */
import { RuntimeBar } from "@/components/runtime/runtime-bar";
import { useChatStore } from "@/stores/chat-store";
import { ChatInput } from "./chat-input";
import { MessageList } from "./message-list";

export function ChatView() {
  const turns = useChatStore((state) => state.turns);

  return (
    <div className="flex h-dvh flex-col">
      <RuntimeBar />
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <MessageList turns={turns} />
        <ChatInput />
      </main>
    </div>
  );
}
