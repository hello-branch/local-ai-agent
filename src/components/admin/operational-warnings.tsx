"use client";

/**
 * OperationalWarnings – 관리자 대시보드 상단 운영 경고 카드
 * =============================================================================
 * 설정 파일 오류(마지막 정상 설정으로 동작 중)·플러그인 재승인/오류를 눈에 띄게 보여 준다.
 * 서비스는 멈추지 않고 계속 동작하므로, 관리자가 "고친 설정이 적용되지 않았다"는 사실을
 * 놓치지 않도록 대시보드 맨 위에 둔다. 스크린 리더가 바로 읽도록 role="alert"를 단다.
 */
import { CircleAlert, FileWarning, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import type { OperationalWarning } from "@/shared/types/operational-warning";

interface OperationalWarningsProps {
  warnings: OperationalWarning[];
}

/** 경고 1건 */
function WarningItem({ warning }: { warning: OperationalWarning }) {
  const isError = warning.severity === "error";
  const Icon = warning.kind === "config-file" ? FileWarning : isError ? CircleAlert : TriangleAlert;
  return (
    <div
      role="alert"
      className={cn(
        "flex flex-col gap-2 rounded-lg border p-3 text-sm sm:flex-row sm:items-start sm:gap-3",
        isError ? "border-destructive bg-destructive/10" : "border-warning bg-warning/10",
      )}
    >
      <Icon className={cn("size-5 shrink-0", isError ? "text-destructive" : "text-warning")} aria-hidden />
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-medium">{warning.title}</p>
        {warning.filePath && (
          <p className="text-xs text-muted-foreground">
            파일: <code className="break-all rounded bg-muted px-1 py-0.5">{warning.filePath}</code>
          </p>
        )}
        {/* 오류 메시지는 줄·열 위치를 포함하므로 줄바꿈·공백을 그대로 보여 준다. */}
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-background/60 p-2 font-mono text-xs">
          {warning.message}
        </pre>
        {warning.status && <p className="text-xs font-medium">{warning.status}</p>}
      </div>
      {warning.href && (
        <Link href={warning.href} className="shrink-0 text-xs text-primary underline-offset-2 hover:underline">
          관리 화면 열기
        </Link>
      )}
    </div>
  );
}

export function OperationalWarnings({ warnings }: OperationalWarningsProps) {
  if (warnings.length === 0) return null;
  return (
    <section aria-label="운영 경고" className="space-y-2">
      {warnings.map((warning) => (
        <WarningItem key={warning.id} warning={warning} />
      ))}
    </section>
  );
}
