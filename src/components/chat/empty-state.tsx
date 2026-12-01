"use client";

/**
 * EmptyState – 대화가 없을 때 안내
 * =============================================================================
 * 업무 모드별 예시 질문을 보여 주고, 누르면 바로 입력란에 채워 보낸다.
 * (data/workspace/samples 의 예제 파일 기준)
 */
import { Code, Database, FileText, MessageSquare } from "lucide-react";
import type { AgentMode } from "@/shared/schemas/agent";
import { useChatStore } from "@/stores/chat-store";

const EXAMPLES: { mode: AgentMode; icon: typeof Code; title: string; prompt: string }[] = [
  {
    mode: "general",
    icon: MessageSquare,
    title: "일반",
    prompt: "오늘이 무슨 요일인지 알려 주고, 1,250,000원의 3.3%를 계산해 줘.",
  },
  {
    mode: "docs",
    icon: FileText,
    title: "문서",
    prompt: "연차휴가 이월 규정이 어떻게 되나요?",
  },
  {
    mode: "code",
    icon: Code,
    title: "코드",
    prompt: "samples 폴더에서 calculateTotal 함수를 찾아서 무슨 일을 하는지 설명해 줘.",
  },
  {
    mode: "data",
    icon: Database,
    title: "데이터",
    prompt: "samples/sales.csv에서 지역별 매출액 합계를 큰 순서대로 보여 줘.",
  },
];

export function EmptyState() {
  const { setMode, send, isRunning } = useChatStore();

  return (
    <div className="space-y-4 py-8 text-center">
      <div>
        <h1 className="text-xl font-semibold">무엇을 도와드릴까요?</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          업무 모드를 고른 뒤 질문하세요. Agent가 작업 폴더의 파일을 확인하며 답합니다.
        </p>
      </div>
      <div className="grid gap-2 text-left sm:grid-cols-2 xl:grid-cols-4">
        {EXAMPLES.map(({ mode, icon: Icon, title, prompt }) => (
          <button
            key={mode}
            type="button"
            disabled={isRunning}
            onClick={() => {
              setMode(mode);
              void send(prompt);
            }}
            className="rounded-lg border bg-card p-3 text-sm transition-colors hover:bg-muted disabled:opacity-50"
          >
            <div className="mb-1 flex items-center gap-1.5 font-medium">
              <Icon className="size-4 text-primary" aria-hidden />
              {title} 예시
            </div>
            <div className="text-xs text-muted-foreground">{prompt}</div>
          </button>
        ))}
      </div>
    </div>
  );
}
