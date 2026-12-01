/**
 * Next.js 서버 시작 훅 (instrumentation)
 * =============================================================================
 * Next.js가 서버를 시작할 때 한 번 register()를 호출한다.
 *
 * 하는 일
 *   1) 필요한 데이터 폴더(작업 폴더, 로그 폴더) 생성
 *   2) 설정·모델 목록 파일을 미리 읽어, 문법·값 오류가 있으면 시작 로그에 바로 표시
 *   3) runtime.autoStart=true면 기본 모드 모델을 자동으로 로드
 *   [Phase 4]
 *   4) 플러그인 폴더 검색 (승인된 플러그인만 Tool로 등록)
 *   5) 서버가 꺼지며 중단된 품질 평가를 "중단"으로 정리
 *   6) VLM 보정 주기 실행 시작 (꺼져 있으면 매번 건너뜀)
 *   7) 코드 자동완성이 켜져 있으면 자동완성 서버를 백그라운드로 시작
 *
 * Edge 런타임에서는 child_process·fs·네이티브 모듈을 쓸 수 없으므로 Node.js 런타임에서만 실행한다.
 *
 * 주의: instrumentation.ts는 Node.js·Edge 양쪽으로 컴파일된다.
 *   `if (NEXT_RUNTIME !== "nodejs") return;` 같은 조기 return 방식은 Edge 번들에서
 *   아래쪽 import가 제거되지 않아 네이티브 모듈(duckdb, @napi-rs/canvas) 번들링 오류가 난다.
 *   반드시 `if (NEXT_RUNTIME === "nodejs") { await import(...) }` 형태를 유지할 것.
 *   (컴파일 시 조건이 상수로 치환되어 Edge 번들에서는 블록 전체가 제거된다.)
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { registerNode } = await import("./instrumentation-node");
    await registerNode();
  }
}
