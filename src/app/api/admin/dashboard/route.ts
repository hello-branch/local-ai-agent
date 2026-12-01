/**
 * GET /api/admin/dashboard – 관리자 대시보드 (설계서 §13) – [Phase 3]
 * =============================================================================
 * - 사용자별 사용량 (오늘 / 최근 7일: 실행 수·토큰, 게이트웨이 요청·토큰)
 * - 최근 7일 종료 사유 분포·평균 생성 속도
 * - 대기열·런타임 상태, 하드웨어 티어·추천 모델·증설 감지 알림
 * [Phase 4]
 * - 최근 7일 일별 추이 (웹·IDE·평가)
 * - 문서·OCR 처리 현황 (상태별 문서 수, OCR·검토 필요·기울기 보정 페이지, VLM 보정)
 * - 코드 자동완성 서버 상태, 플러그인 요약, 최근 품질 평가
 * - 운영 경고: 설정 파일 오류(마지막 정상 설정으로 동작 중), 플러그인 재승인 필요·오류
 */
import { getContainer } from "@/server/container";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";
import { startOfToday } from "@/server/services/usage-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    const {
      auditRepository,
      runtimeService,
      tierService,
      queue,
      configService,
      documentRepository,
      completionService,
      pluginService,
      ocrCorrectionService,
      evalService,
      operationalWarningsService,
    } = getContainer();
    const plugins = pluginService.list();
    const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const hardware = await runtimeService.getHardware();
    return ok({
      mode: configService.get().mode,
      usageToday: auditRepository.usageByUser(startOfToday()),
      usageWeek: auditRepository.usageByUser(weekAgo),
      runsWeek: auditRepository.runStats(weekAgo),
      queue: queue.stats,
      runtime: await runtimeService.getStatus(),
      tier: tierService.report(hardware),
      // ---- Phase 4 ----
      trend: auditRepository.dailyTrend(weekAgo),
      ocr: { ...documentRepository.ocrOverview(), vlm: ocrCorrectionService.getStatus() },
      completion: await completionService.getStatus(),
      plugins: {
        total: plugins.length,
        enabled: plugins.filter((p) => p.status === "enabled").length,
        changed: plugins.filter((p) => p.status === "changed").length,
        error: plugins.filter((p) => p.status === "error").length,
      },
      latestEval: evalService.listRuns(1)[0] ?? null,
      // 상단 경고 카드: 설정 파일 오류(마지막 정상 설정으로 동작 중)·플러그인 재승인/오류
      warnings: operationalWarningsService.list(),
    });
  });
}
