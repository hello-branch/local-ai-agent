"use client";

/**
 * ChatView – 메인 화면 (상태바 + 대화 + 입력 + 설정 패널)
 * =============================================================================
 * 레이아웃 (반응형)
 *   ┌───────────────── RuntimeBar ─────────────────┐
 *   │ 대화 목록 (스크롤)                 │ 설정 패널  │  ← lg 이상: 오른쪽 고정
 *   │                                   │ (실행 제한, │     lg 미만: [설정] 버튼으로 여는 오버레이
 *   │ 입력란                             │  모델 목록) │
 *   └──────────────────────────────────────────────┘
 */
import { Settings2 } from "lucide-react";
import { useState } from "react";
import { RuntimeBar } from "@/components/runtime/runtime-bar";
import { SettingsPanel } from "@/components/settings/settings-panel";
import { Button } from "@/components/ui/button";
import { useChatStore } from "@/stores/chat-store";
import { ChatInput } from "./chat-input";
import { MessageList } from "./message-list";

export function ChatView() {
  const turns = useChatStore((state) => state.turns);
  const [settingsOpen, setSettingsOpen] = useState(false);

  return (
    <div className="flex h-dvh flex-col">
      <RuntimeBar />
      <div className="relative flex min-h-0 flex-1">
        <main className="flex min-w-0 flex-1 flex-col">
          {/* 좁은 화면에서만 보이는 설정 열기 버튼 */}
          <div className="absolute top-2 right-2 z-10 lg:hidden">
            <Button size="sm" variant="outline" onClick={() => setSettingsOpen(true)}>
              <Settings2 aria-hidden />
              설정
            </Button>
          </div>
          <MessageList turns={turns} />
          <ChatInput />
        </main>
        <SettingsPanel open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      </div>
    </div>
  );
}
