"use client";

/**
 * ToolCallCard – Tool 호출 1건 표시
 * =============================================================================
 * Agent가 어떤 Tool을 어떤 인자로 불렀고 결과가 무엇이었는지 투명하게 보여 준다.
 * (작은 모델의 판단 과정을 사용자가 검증할 수 있어야 하므로)
 * 인자·결과는 길 수 있어 기본으로 접어 두고, 클릭하면 펼친다.
 */
import { CircleAlert, CircleCheck, LoaderCircle, Wrench } from "lucide-react";
import { cn, formatDuration } from "@/lib/utils";
import type { ToolCallView } from "@/stores/chat-store";

/** Tool 이름의 한국어 설명 */
const TOOL_LABELS: Record<string, string> = {
  get_current_time: "현재 시간 확인",
  calculator: "계산",
  list_files: "파일 목록",
  read_file: "파일 읽기",
  search_code: "코드 검색",
  describe_data: "데이터 구조 확인",
  query_data: "데이터 질의(SQL)",
  list_collections: "문서 컬렉션 목록",
  search_documents: "문서 검색",
  get_document_section: "문서 앞뒤 읽기",
  propose_patch: "파일 수정 제안",
  write_file: "파일 저장",
  run_shell: "명령 실행",
};

/** 인자를 한 줄 요약으로 (카드 제목 옆에 표시) */
function summarizeArgs(args: unknown): string {
  if (args === null || typeof args !== "object") return String(args ?? "");
  const record = args as Record<string, unknown>;
  const preferred = record.path ?? record.query ?? record.command ?? record.expression ?? record.sql;
  const text = typeof preferred === "string" ? preferred : JSON.stringify(args);
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

export function ToolCallCard({ call }: { call: ToolCallView }) {
  return (
    <details className="group rounded-md border bg-muted/40 text-sm">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2">
        {call.status === "running" && <LoaderCircle className="size-4 shrink-0 animate-spin text-primary" aria-label="실행 중" />}
        {call.status === "ok" && <CircleCheck className="size-4 shrink-0 text-success" aria-label="성공" />}
        {call.status === "error" && <CircleAlert className="size-4 shrink-0 text-destructive" aria-label="실패" />}
        <Wrench className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="shrink-0 font-medium">{TOOL_LABELS[call.name] ?? call.name}</span>
        <code className="min-w-0 truncate text-xs text-muted-foreground">{summarizeArgs(call.arguments)}</code>
        {call.durationMs !== undefined && (
          <span className="ml-auto shrink-0 text-xs text-muted-foreground">{formatDuration(call.durationMs)}</span>
        )}
      </summary>
      <div className="space-y-2 border-t px-3 py-2">
        <div>
          <div className="mb-1 text-xs font-medium text-muted-foreground">인자 ({call.name})</div>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-card p-2 font-mono text-xs">
            {JSON.stringify(call.arguments, null, 2)}
          </pre>
        </div>
        {call.output !== undefined && (
          <div>
            <div className="mb-1 text-xs font-medium text-muted-foreground">결과</div>
            <pre
              className={cn(
                "max-h-72 overflow-auto whitespace-pre-wrap rounded bg-card p-2 font-mono text-xs",
                call.status === "error" && "text-destructive",
              )}
            >
              {call.output}
            </pre>
          </div>
        )}
      </div>
    </details>
  );
}
