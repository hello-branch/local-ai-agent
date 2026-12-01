/**
 * 루트 레이아웃
 * =============================================================================
 * 모든 페이지에 공통으로 적용되는 HTML 뼈대.
 * - lang="ko": 스크린 리더·브라우저 번역·한글 줄바꿈 처리를 한국어 기준으로
 * - 외부 폰트(next/font/google)는 폐쇄망에서 쓸 수 없으므로 globals.css의 시스템 글꼴을 사용
 */
import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "로컬 AI Agent",
  description: "폐쇄망용 로컬 AI Agent – 문서·코드·데이터 업무 보조",
};

/** 모바일 화면 대응 (반응형) */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="ko">
      <body className="antialiased">{children}</body>
    </html>
  );
}
