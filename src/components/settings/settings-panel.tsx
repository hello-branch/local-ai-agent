"use client";

/**
 * SettingsPanel – 오른쪽 설정 패널 (실행 제한 + 모델 목록 + 쉘 정책 시뮬레이터 + 작업 폴더 안내)
 * =============================================================================
 * 넓은 화면(lg 이상)에서는 채팅 오른쪽에 고정 표시되고,
 * 좁은 화면(모바일·좁은 창)에서는 상단 [설정] 버튼으로 열고 닫는 덮개(오버레이)로 표시된다.
 */
import { X } from "lucide-react";
import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { WorkspacePicker } from "@/components/workspace/workspace-picker";
import { useRuntimeStore } from "@/stores/runtime-store";
import { LimitsForm } from "./limits-form";
import { ModelsPanel } from "./models-panel";
import { ShellSimulator } from "./shell-simulator";

export function SettingsPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { config, loadConfigAndModels } = useRuntimeStore();

  // 처음 표시될 때 설정·모델 목록을 불러온다.
  useEffect(() => {
    void loadConfigAndModels();
  }, [loadConfigAndModels]);

  return (
    <>
      {/* 좁은 화면용 배경 (누르면 닫힘) */}
      {open && <div className="fixed inset-0 z-30 bg-black/40 lg:hidden" onClick={onClose} aria-hidden />}

      <aside
        className={cn(
          // 좁은 화면: 오른쪽에서 밀려 나오는 패널 / 넓은 화면: 고정 사이드바
          "fixed inset-y-0 right-0 z-40 w-[min(22rem,100vw)] overflow-y-auto border-l bg-background p-3 transition-transform",
          open ? "translate-x-0" : "translate-x-full",
          "lg:static lg:z-auto lg:w-80 lg:translate-x-0 lg:shrink-0",
        )}
        aria-label="설정 패널"
      >
        <div className="mb-2 flex items-center justify-between lg:hidden">
          <span className="text-sm font-semibold">설정</span>
          <Button size="icon" variant="ghost" onClick={onClose} aria-label="설정 닫기">
            <X aria-hidden />
          </Button>
        </div>

        <div className="space-y-3">
          <Card>
            <CardHeader>
              <CardTitle>실행 제한</CardTitle>
              <CardDescription>관리자 정책 값이 최대치입니다. 더 낮게만 바꿀 수 있고, 계정 기본값으로 저장할 수도 있습니다.</CardDescription>
            </CardHeader>
            <CardContent>
              {config ? (
                <LimitsForm max={config.limits} locked={config.lockedLimits} userSettings={config.userSettings} onSavedDefaults={() => void loadConfigAndModels()} />
              ) : <p className="text-xs text-muted-foreground">불러오는 중…</p>}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>등록 모델</CardTitle>
              <CardDescription>중국 모델·비허용 라이선스는 정책 검사에서 차단됩니다.</CardDescription>
            </CardHeader>
            <CardContent>
              <ModelsPanel />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>쉘 정책 시뮬레이터</CardTitle>
              <CardDescription>명령을 실행하지 않고 현재 정책의 판정(자동·승인·거부)만 확인합니다.</CardDescription>
            </CardHeader>
            <CardContent>
              <ShellSimulator />
            </CardContent>
          </Card>

          {config && (
            <Card>
              <CardHeader>
                <CardTitle>작업 폴더</CardTitle>
                <CardDescription>Agent와 플러그인은 선택한 폴더 안의 파일만 읽고 쓸 수 있습니다. 하위 폴더를 고르면 범위가 더 좁아집니다.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-1 text-xs">
                <WorkspacePicker variant="full" rootDir={config.workspaceDir} />
                {config.configPath && (
                  <p className="text-muted-foreground">
                    설정 파일: <code className="break-all">{config.configPath}</code>
                  </p>
                )}
                <p className="text-muted-foreground">
                  오늘 사용: {config.usageToday.used.toLocaleString("ko-KR")} 토큰
                  {config.usageToday.quota > 0 && ` / 한도 ${config.usageToday.quota.toLocaleString("ko-KR")}`}
                </p>
                {config.gateway.enabled && (
                  <p className="text-muted-foreground">
                    IDE 연결: <code>/v1</code> · MCP: <code>/mcp</code> (자세한 설정은 IDE 연동 화면)
                  </p>
                )}
              </CardContent>
            </Card>
          )}
        </div>
      </aside>
    </>
  );
}
