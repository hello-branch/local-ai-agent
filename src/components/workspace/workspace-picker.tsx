"use client";

/**
 * WorkspacePicker – 현재 작업 폴더 표시 + [변경] 버튼
 * =============================================================================
 * 채팅 입력란 위와 관리 → 채팅 설정 화면에서 같이 쓴다.
 *   variant="compact" : 입력란 도구 줄용 작은 버튼 ("📁 보고서/2026")
 *   variant="full"    : 채팅 설정 화면용 (경로 제한 안내 + 선택 폴더 + 버튼)
 * 선택은 채팅 스토어(workDir)에 저장되어 다음 질문부터 적용된다.
 */
import { FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chat-store";
import { WorkspaceFolderDialog } from "./workspace-folder-dialog";

interface WorkspacePickerProps {
  variant?: "compact" | "full";
  /** 작업 폴더 최상위 절대 경로 (full 표시용, 설정 요약에서 받음) */
  rootDir?: string;
  className?: string;
}

export function WorkspacePicker({ variant = "compact", rootDir, className }: WorkspacePickerProps) {
  const workDir = useChatStore((s) => s.workDir);
  const setWorkDir = useChatStore((s) => s.setWorkDir);
  const hydrateWorkDir = useChatStore((s) => s.hydrateWorkDir);
  const isRunning = useChatStore((s) => s.isRunning);
  const [open, setOpen] = useState(false);

  // 브라우저에 기억한 선택 불러오기 (서버 렌더링과 어긋나지 않도록 마운트 후)
  useEffect(() => {
    hydrateWorkDir();
  }, [hydrateWorkDir]);

  const label = workDir || "전체";
  const dialog = open && (
    <WorkspaceFolderDialog
      current={workDir}
      onClose={() => setOpen(false)}
      onSelect={(path) => {
        setWorkDir(path);
        setOpen(false);
      }}
    />
  );

  if (variant === "full") {
    return (
      <div className={cn("space-y-1.5 text-xs", className)}>
        {rootDir && (
          <p className="text-muted-foreground">
            경로 제한(최상위): <code className="block break-all rounded bg-muted px-2 py-1 text-foreground">{rootDir}</code>
          </p>
        )}
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground">이번 대화:</span>
          <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1" title={workDir || "작업 폴더 전체"}>
            {workDir ? `${workDir}/` : "작업 폴더 전체"}
          </code>
          <Button size="sm" variant="outline" onClick={() => setOpen(true)} disabled={isRunning}>
            변경
          </Button>
        </div>
        {dialog}
      </div>
    );
  }

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        className={cn("h-8 max-w-[40vw] text-xs sm:max-w-[14rem]", className)}
        onClick={() => setOpen(true)}
        disabled={isRunning}
        aria-label={`작업 폴더: ${workDir || "전체"} (변경)`}
        title={`작업 폴더: ${workDir || "전체"} – Agent는 이 폴더 안의 파일만 사용합니다`}
      >
        <FolderOpen aria-hidden />
        <span className="truncate">{label}</span>
      </Button>
      {dialog}
    </>
  );
}
