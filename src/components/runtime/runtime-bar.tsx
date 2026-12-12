"use client";

/**
 * RuntimeBar – 화면 상단 모델 상태 표시줄
 * =============================================================================
 * - llama-server 상태(준비/로드 중/중지/오류), 로드된 모델, 백엔드·GPU 레이어·컨텍스트 표시
 * - 빠른/품질 모드 선택 후 [모델 시작] / [모델 종료]
 * - 오류가 있으면 메시지와 llama-server 최근 로그(펼치기)를 보여 준다.
 * - [Phase 2] 화면 이동(채팅 / 문서)과 임베딩(문서 의미 검색) 서버 상태를 함께 표시한다.
 * - 상태는 3초(로드 중에는 1초) 간격으로 다시 조회한다.
 * - [Phase 3] 메뉴: 채팅·문서·IDE 연동·(관리자) 관리, 오른쪽에 사용자 메뉴(계정·로그아웃)
 *             모델 시작·종료는 관리자에게만 보인다(서버도 관리자만 허용).
 */
import { Cpu, LoaderCircle, Play, Server, Square } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/form-controls";
import { useCurrentUser } from "@/components/auth/current-user";
import { UserMenu } from "@/components/layout/user-menu";
import { cn, formatBytes } from "@/lib/utils";
import type { LlmMode } from "@/shared/schemas/config";
import type { RuntimeState } from "@/shared/types/runtime";
import { useRuntimeStore } from "@/stores/runtime-store";

/** 상태별 표시 문구와 색상 */
const STATE_VIEW: Record<RuntimeState, { label: string; variant: "success" | "warning" | "secondary" | "destructive" }> = {
  ready: { label: "준비됨", variant: "success" },
  starting: { label: "모델 로드 중", variant: "warning" },
  stopping: { label: "종료 중", variant: "warning" },
  stopped: { label: "중지됨", variant: "secondary" },
  error: { label: "오류", variant: "destructive" },
};

export function RuntimeBar() {
  const { status, error, busy, refreshStatus, start, stop } = useRuntimeStore();
  const [mode, setMode] = useState<LlmMode>("quality");
  const pathname = usePathname();
  const { user } = useCurrentUser();
  const links = [
    { href: "/", label: "채팅" },
    { href: "/documents", label: "문서" },
    { href: "/ide", label: "IDE 연동" },
    ...(user.role === "admin" ? [{ href: "/admin", label: "관리" }] : []),
  ];
  /** 현재 경로가 메뉴에 해당하는지 (관리 하위 화면 포함) */
  const isActive = (href: string) => (href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`));

  // 상태 주기적 조회 (로드 중에는 더 자주)
  const state = status?.state;
  useEffect(() => {
    void refreshStatus();
    const interval = setInterval(() => void refreshStatus(), state === "starting" || state === "stopping" ? 1_000 : 3_000);
    return () => clearInterval(interval);
  }, [refreshStatus, state]);

  // 서버의 현재 모드를 선택 상자 초기값으로 맞춘다.
  useEffect(() => {
    if (status?.mode) setMode(status.mode);
  }, [status?.mode]);

  const view = status ? STATE_VIEW[status.state] : null;
  const isBusy = busy || state === "starting" || state === "stopping";

  return (
    <div className="border-b bg-card">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
        {/* 제목 + 화면 이동 */}
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2 font-semibold">
            <Server className="size-5 text-primary" aria-hidden />
            <span className="hidden sm:inline">로컬 AI Agent</span>
          </div>
          <nav className="flex gap-1 text-sm" aria-label="화면 이동">
            {links.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className={cn(
                  "rounded-md px-2.5 py-1 transition-colors hover:bg-muted",
                  isActive(link.href) && "bg-secondary font-medium text-secondary-foreground",
                )}
              >
                {link.label}
              </Link>
            ))}
          </nav>
        </div>

        {/* 상태 */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-sm">
          {view ? (
            <Badge variant={view.variant}>
              {state === "starting" && <LoaderCircle className="size-3 animate-spin" aria-hidden />}
              {view.label}
            </Badge>
          ) : (
            <Badge variant="secondary">상태 확인 중</Badge>
          )}
          {status?.modelName && <span className="truncate font-medium">{status.modelName}</span>}
          {status?.backend && (
            <span className="text-xs text-muted-foreground">
              {status.backend.toUpperCase()}
              {status.nGpuLayers !== null && status.backend === "cuda" && ` · GPU 레이어 ${status.nGpuLayers === 999 ? "전체" : status.nGpuLayers}`}
              {status.contextSize !== null && ` · 컨텍스트 ${status.contextSize.toLocaleString("ko-KR")}`}
            </span>
          )}
          {status && (status.queue.running > 0 || status.queue.waiting > 0) && (
            <span className="text-xs text-muted-foreground">
              추론 중 {status.queue.running} · 대기 {status.queue.waiting}
            </span>
          )}
          {status?.embedding && (
            <Badge
              variant={status.embedding.state === "ready" ? "outline" : status.embedding.state === "error" ? "destructive" : "secondary"}
              title={status.embedding.lastError ?? status.embedding.modelName ?? status.embedding.modelId}
            >
              의미 검색 {status.embedding.state === "ready" ? "준비" : status.embedding.state === "starting" ? "시작 중" : status.embedding.state === "error" ? "오류" : "대기"}
            </Badge>
          )}
          {status?.hardware && (
            <span className="hidden items-center gap-1 text-xs text-muted-foreground xl:inline-flex" title={status.hardware.cpuModel}>
              <Cpu className="size-3" aria-hidden />
              RAM {formatBytes(status.hardware.totalRamBytes)}
              {status.hardware.gpu ? ` · ${status.hardware.gpu.name} ${formatBytes(status.hardware.gpu.totalVramBytes)}` : " · GPU 없음"}
            </span>
          )}
        </div>

        {/* 제어 (관리자만, 외부 서버 모드에서는 숨김) */}
        {status?.managed !== false && user.role === "admin" && (
          <div className="flex items-center gap-2">
            <Select
              aria-label="모델 모드"
              className="h-8 w-auto text-xs"
              value={mode}
              onChange={(e) => setMode(e.target.value as LlmMode)}
              disabled={isBusy}
            >
              <option value="quality">품질 모드</option>
              <option value="fast">빠른 모드</option>
            </Select>
            <Button size="sm" onClick={() => void start(mode)} disabled={isBusy}>
              <Play aria-hidden />
              {state === "ready" ? "모델 전환" : "모델 시작"}
            </Button>
            <Button size="sm" variant="outline" onClick={() => void stop()} disabled={isBusy || state === "stopped"}>
              <Square aria-hidden />
              종료
            </Button>
          </div>
        )}
        <UserMenu />
      </div>

      {/* 오류 + 최근 로그 */}
      {(error || status?.lastError) && (
        <div className="mx-auto max-w-7xl px-4 pb-2.5">
          <div
            className={
              // 준비 완료 상태의 lastError는 실패가 아니라 안내다(예: GPU 대신 CPU로 실행, 이전 모델로 복구).
              !error && status?.state === "ready"
                ? "rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
                : "rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            }
          >
            {error ?? status?.lastError}
            {status && status.recentLogs.length > 0 && (
              <details className="mt-1 text-xs text-foreground">
                <summary className="cursor-pointer text-muted-foreground">llama-server 최근 로그 보기</summary>
                <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 font-mono">
                  {status.recentLogs.join("\n")}
                </pre>
              </details>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
