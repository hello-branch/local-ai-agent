/**
 * 문서 관리 페이지 (/documents) – [Phase 2]
 * =============================================================================
 * 컬렉션 만들기, 문서 업로드, 처리 상태 확인, OCR 검토를 한 화면에서 한다.
 * 상호작용은 클라이언트 컴포넌트(DocumentsView)가 담당한다.
 */
import type { Metadata } from "next";
import { DocumentsView } from "@/components/documents/documents-view";

export const metadata: Metadata = { title: "문서 관리 – 로컬 AI Agent" };

export default function DocumentsPage() {
  return <DocumentsView />;
}
