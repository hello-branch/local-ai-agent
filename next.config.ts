/**
 * Next.js 설정
 *
 * 폐쇄망 배포를 전제로 다음을 설정한다.
 * - output: "standalone"  → `.next/standalone`에 node_modules 일부까지 포함한 실행 패키지를 만든다.
 *                           Portable Node.js와 함께 USB로 반입하면 `node scripts/start-standalone.mjs`로 실행된다.
 * - serverExternalPackages → 네이티브 바이너리(.node)나 런타임 파일 경로를 쓰는 패키지는
 *                           번들링하지 않고 런타임에 node_modules에서 그대로 불러온다.
 *     · @duckdb/*        : 데이터 질의 (네이티브)
 *     · sharp, @napi-rs/canvas : 이미지 전처리·PDF 렌더링 (네이티브)
 *     · pdfjs-dist       : PDF 파싱 (worker·글꼴·CMap 파일을 경로로 읽음)
 *     · mammoth, exceljs : DOCX·XLSX 파싱 (용량이 커서 번들 제외)
 * - outputFileTracingIncludes → standalone 빌드는 import된 JS만 복사하므로,
 *     pdfjs의 CMap(한국어 CID 글꼴 해석)·표준 글꼴 데이터·작업자(worker) 파일을 명시적으로 포함한다.
 * - 텔레메트리 차단은 환경변수 NEXT_TELEMETRY_DISABLED=1 로 처리한다(.env.example 참고).
 */
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 독립 실행형 빌드 산출물 생성 (폐쇄망 반입용)
  output: "standalone",

  // 번들에서 제외하고 런타임에 불러올 패키지
  serverExternalPackages: [
    "@duckdb/node-api",
    "@duckdb/node-bindings",
    "sharp",
    "@napi-rs/canvas",
    "pdfjs-dist",
    "mammoth",
    "exceljs",
  ],

  // standalone 빌드에 함께 복사할 데이터 파일 (모든 서버 경로 공통)
  outputFileTracingIncludes: {
    "/**": [
      "./node_modules/pdfjs-dist/cmaps/**",
      "./node_modules/pdfjs-dist/standard_fonts/**",
      // Node에서 pdfjs는 작업자(worker) 파일을 실행 중에 동적으로 불러오므로 추적되지 않는다.
      "./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
    ],
  },

  // 응답 헤더에 "X-Powered-By: Next.js"를 넣지 않는다 (불필요한 정보 노출 방지)
  poweredByHeader: false,

  // React 개발 모드 이중 렌더링 검사 활성화 (부작용 있는 코드 조기 발견)
  reactStrictMode: true,
};

export default nextConfig;
