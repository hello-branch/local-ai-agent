"use client";

/**
 * AdminChatSettings – 채팅 설정 (/admin/chat-settings)
 * =============================================================================
 * 예전에 채팅 화면 오른쪽 패널에 있던 항목을 관리 메뉴로 옮긴 화면.
 *   - 실행 제한   : 이번 세션의 실행 상한(정책 최대치 이하)과 계정 기본값 저장
 *   - 작업 폴더   : 경로 제한 최상위 위치 확인과 이번 대화에 쓸 하위 폴더 선택
 *   - 쉘 정책 시뮬레이터 : 명령을 실행하지 않고 현재 정책의 판정만 확인
 * 실행 제한·작업 폴더 값은 브라우저 상태(chat-store)에 들어가므로, 이 화면에서 바꾼 뒤
 * 채팅 화면으로 돌아가면 이후 질문부터 적용된다. (새로고침하면 세션 값은 사라진다)
 */
import { useEffect } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { LimitsForm } from "@/components/settings/limits-form";
import { ShellSimulator } from "@/components/settings/shell-simulator";
import { WorkspacePicker } from "@/components/workspace/workspace-picker";
import { useRuntimeStore } from "@/stores/runtime-store";

export function AdminChatSettings() {
  const { config, loadConfig } = useRuntimeStore();

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle>실행 제한</CardTitle>
          <CardDescription>
            정책 설정의 실행 상한이 최대치입니다. 더 낮게만 바꿀 수 있고, 계정 기본값으로 저장할 수도 있습니다. [적용]한 값은 채팅 화면의 이후 질문부터 쓰입니다.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {config ? (
            <LimitsForm max={config.limits} locked={config.lockedLimits} userSettings={config.userSettings} onSavedDefaults={() => void loadConfig()} />
          ) : (
            <p className="text-xs text-muted-foreground">불러오는 중…</p>
          )}
        </CardContent>
      </Card>

      <div className="space-y-4">
        <Card>
          <CardHeader>
            <CardTitle>작업 폴더</CardTitle>
            <CardDescription>
              Agent와 플러그인은 선택한 폴더 안의 파일만 읽고 쓸 수 있습니다. 하위 폴더를 고르면 범위가 더 좁아집니다. 채팅 입력란의 📁 버튼으로도 바꿀 수 있습니다.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-1 text-xs">
            {config ? (
              <>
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
              </>
            ) : (
              <p className="text-muted-foreground">불러오는 중…</p>
            )}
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
      </div>
    </div>
  );
}
