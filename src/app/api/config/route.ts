/**
 * GET /api/config – 화면 표시에 필요한 설정 요약
 * =============================================================================
 * 채팅 화면의 "실행 제한" 폼이 정책 최대치(유효 설정값)를 입력 최대값으로 쓰기 위해 조회한다.
 * 설정 파일 전체를 보내지 않고 화면에 필요한 값만 골라 보낸다. (API 키 해시 등 제외)
 * [Phase 3] 로그인 사용자·잠긴 항목·개인 기본값·오늘 사용량을 함께 보낸다.
 */
import type { ConfigSummary } from "@/shared/types/config-summary";
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";
import { workspaceFor } from "@/server/workspace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const { configService, policyService, usageService } = getContainer();
    const config = configService.get();
    const summary: ConfigSummary = {
      mode: config.mode,
      limits: {
        maxIterations: config.agent.maxIterations,
        maxTotalToolCalls: config.agent.maxTotalToolCalls,
        maxGeneratedTokens: config.agent.maxGeneratedTokens,
        maxTotalTokens: config.agent.maxTotalTokens,
        maxWallTimeSec: config.agent.maxWallTimeSec,
        maxTokensPerResponse: config.llm.maxTokensPerResponse,
        temperature: config.llm.temperature,
      },
      llm: {
        defaultMode: config.llm.defaultMode,
        fastModelId: config.llm.fastModelId,
        qualityModelId: config.llm.qualityModelId,
        contextSize: config.llm.contextSize,
      },
      gateway: { enabled: config.gateway.enabled, requireApiKey: config.gateway.requireApiKey || config.mode === "multi" },
      workspaceDir: workspaceFor(config, configService.getPaths().workspaceDir, user).root,
      // 서버 내부 경로는 관리자에게만 보여 준다.
      configPath: user.role === "admin" ? configService.sourcePath : null,
      user,
      lockedLimits: [...configService.lockedLimits()],
      userSettings: policyService.getUserSettings(user.id),
      usageToday: usageService.today(user.id),
      shellEnabled: config.shell.mode === "enabled",
      completionEnabled: config.completion.enabled,
    };
    return ok(summary);
  });
}
