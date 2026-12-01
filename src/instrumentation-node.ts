  /**
 * Node.js 런타임 전용 서버 시작 로직
 * =============================================================================
 * src/instrumentation.ts 의 register()에서 Node.js 런타임일 때만 동적 import 된다.
 * 이 파일은 child_process·fs·네이티브 모듈(duckdb, canvas, sharp)을 간접적으로 사용하므로
 * Edge 번들에 포함되면 안 된다. (하는 일 목록은 instrumentation.ts 주석 참고)
 */
export async function registerNode(): Promise<void> {
  const fs = await import("node:fs");
  const { getContainer } = await import("./server/container");
  const { errorMessage } = await import("./server/errors");
  const { startLogRetention } = await import("./server/logs/log-retention");

  try {
    const {
      configService,
      modelService,
      runtimeService,
      documentService,
      embeddingService,
      tierService,
      pluginService,
      ocrCorrectionService,
      completionService,
      evalRepository,
    } = getContainer();
    const config = configService.get();
    const paths = configService.getPaths();

    fs.mkdirSync(paths.workspaceDir, { recursive: true });
    fs.mkdirSync(paths.logsDir, { recursive: true });
    fs.mkdirSync(paths.documentsDir, { recursive: true });

    // 보존 기간이 지난 로그 파일 자동 삭제 (시작 시 1회 + 6시간마다)
    startLogRetention(
      () => configService.getPaths().logsDir,
      () => configService.get().logs.retentionDays,
    );

    // [Phase 2] 지난 실행에서 처리 도중 멈춘 문서를 다시 처리한다.
    const resumed = documentService.resumeUnfinished();
    if (resumed > 0) console.info(`[startup] 미완료 문서 ${resumed}건을 다시 처리합니다.`);

    // [Phase 4] 플러그인 검색
    const plugins = pluginService.scan();
    const enabledPlugins = plugins.filter((p) => p.status === "enabled");
    if (plugins.length > 0) {
      console.info(`[startup] 플러그인 ${plugins.length}개 (사용 중 ${enabledPlugins.length}개)`);
      for (const p of plugins.filter((x) => x.status === "changed")) {
        console.warn(`[startup] 플러그인 파일이 승인 후 바뀌어 사용 중지됨: ${p.id} → 관리 화면에서 다시 승인하세요.`);
      }
    }
    // [Phase 4] 지난 실행에서 끝나지 않은 품질 평가 정리
    const interrupted = evalRepository.markInterrupted();
    if (interrupted > 0) console.info(`[startup] 중단된 품질 평가 ${interrupted}건을 정리했습니다.`);
    // [Phase 4] VLM 보정 주기 실행
    ocrCorrectionService.start();

    // 모델 정책 위반을 시작 시점에 알려 준다.
    for (const model of modelService.list()) {
      if (!model.policyPassed) {
        console.warn(`[startup] 정책 위반 모델(로드 불가): ${model.id} → ${model.policyViolations.join(" / ")}`);
      }
    }

    // [Phase 3] 하드웨어 감지 → 지난 기록과 비교해 증설·변경이 있으면 관리자 대시보드에 알림
    const hardware = await runtimeService.getHardware(true);
    if (tierService.recordHardware(hardware)) {
      console.info(`[startup] 하드웨어 변경 감지 → 관리자 대시보드에서 추천 모델을 확인하세요. (티어 ${tierService.report(hardware).tier})`);
    }

    console.info(`[startup] 운영 모드: ${config.mode === "multi" ? "다중 사용자(로그인 필요)" : "단일 사용자"}`);
    console.info(`[startup] 설정 파일: ${configService.sourcePath}`);
    console.info(`[startup] 작업 폴더: ${paths.workspaceDir}`);
    console.info(
      `[startup] llama-server: ${config.runtime.manageProcess ? "앱이 직접 관리" : `외부 서버 사용(${config.runtime.externalBaseUrl})`}`,
    );

    // [Phase 4] 코드 자동완성 서버 (켜져 있을 때만, 실패해도 다른 기능은 계속)
    if (config.completion.enabled && config.completion.manageProcess) {
      console.info(`[startup] 코드 자동완성 서버 시작: ${config.completion.modelId}`);
      void completionService.start().catch((error: unknown) => console.error(`[startup] 자동완성 서버 시작 실패: ${errorMessage(error)}`));
    }

    // 임베딩 서버 미리 시작 (백그라운드): 첫 문서 검색·색인이 서버 기동(콜드 스타트)을 기다리지 않게 한다.
    // 시작을 막지 않고, 실패해도 검색 시점에 다시 시도하므로 로그만 남긴다.
    if (config.embedding.enabled && config.embedding.manageProcess) {
      console.info(`[startup] 임베딩 서버 미리 시작: ${config.embedding.modelId}`);
      void embeddingService
        .ensureReady()
        .catch((error: unknown) => console.error(`[startup] 임베딩 서버 시작 실패(검색 시 다시 시도): ${errorMessage(error)}`));
    }

    if (config.runtime.manageProcess && config.runtime.autoStart) {
      console.info(`[startup] 기본 모델 자동 로드 시작 (모드: ${config.llm.defaultMode})`);
      await runtimeService.start();
    }
  } catch (error) {
    // 설정 오류가 있어도 웹 화면은 떠야 원인을 확인할 수 있으므로 서버는 계속 실행한다.
    console.error(`[startup] 초기화 오류: ${errorMessage(error)}`);
  }
}
