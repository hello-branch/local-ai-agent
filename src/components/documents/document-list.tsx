"use client";

/**
 * DocumentList – 컬렉션의 문서 목록과 처리 상태
 * =============================================================================
 * 문서마다 상태(대기·처리 중·완료·오류), 진행 상황(OCR n/m쪽 등), 페이지·OCR·검토 필요 수,
 * 청크 수를 보여 주고 [OCR 검토] [다시 처리] [삭제]를 제공한다.
 * 화면 너비에 따라 한 줄 카드가 자연스럽게 줄바꿈되도록 flex-wrap 레이아웃을 쓴다(반응형).
 */
import { FileText, LoaderCircle, RefreshCw, ScanText, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatBytes } from "@/lib/utils";
import type { DocumentInfo, DocumentStatus } from "@/shared/schemas/document";
import { useDocumentsStore } from "@/stores/documents-store";

const STATUS_VIEW: Record<DocumentStatus, { label: string; variant: "secondary" | "warning" | "success" | "destructive" }> = {
  pending: { label: "대기", variant: "secondary" },
  processing: { label: "처리 중", variant: "warning" },
  ready: { label: "검색 가능", variant: "success" },
  error: { label: "오류", variant: "destructive" },
};

/** readOnly: [Phase 3] 쓰기 권한이 없는 공유 컬렉션 – 목록만 보여 주고 변경 버튼은 숨긴다 */
export function DocumentList({ onReview, readOnly = false }: { onReview: (doc: DocumentInfo) => void; readOnly?: boolean }) {
  const { documents, deleteDocument, reindexDocument } = useDocumentsStore();

  if (documents.length === 0) {
    return <p className="py-6 text-center text-sm text-muted-foreground">{readOnly ? "아직 문서가 없습니다." : "아직 문서가 없습니다. 위에서 파일을 올려 주세요."}</p>;
  }

  return (
    <ul className="divide-y rounded-lg border bg-card">
      {documents.map((doc) => {
        const status = STATUS_VIEW[doc.status];
        const busy = doc.status === "pending" || doc.status === "processing";
        const canReview = doc.pageCount > 0 && [".pdf", ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp"].includes(doc.extension);
        return (
          <li key={doc.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5 text-sm">
            <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-medium" title={doc.fileName}>
              {doc.fileName}
            </span>
            <Badge variant={status.variant}>
              {busy && <LoaderCircle className="size-3 animate-spin" aria-hidden />}
              {status.label}
              {doc.progress ? ` · ${doc.progress}` : ""}
            </Badge>
            <span className="text-xs text-muted-foreground">
              {formatBytes(doc.sizeBytes)} · {doc.pageCount}쪽 · 청크 {doc.chunkCount}
              {doc.ocrPageCount > 0 && ` · OCR ${doc.ocrPageCount}쪽`}
            </span>
            {doc.reviewPageCount > 0 && <Badge variant="warning">검토 필요 {doc.reviewPageCount}쪽</Badge>}
            {!readOnly && (
            <div className="flex gap-1">
              {canReview && (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => onReview(doc)}>
                  <ScanText aria-hidden />
                  OCR 검토
                </Button>
              )}
              <Button
                size="icon"
                variant="ghost"
                className="size-8"
                disabled={busy}
                title="다시 처리(파싱·OCR부터)"
                aria-label={`${doc.fileName} 다시 처리`}
                onClick={() => void reindexDocument(doc.id, true)}
              >
                <RefreshCw aria-hidden />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="size-8 text-destructive"
                title="삭제"
                aria-label={`${doc.fileName} 삭제`}
                onClick={() => void deleteDocument(doc.id)}
              >
                <Trash2 aria-hidden />
              </Button>
            </div>
            )}
            {doc.errorMessage && (
              <p className={`w-full text-xs ${doc.status === "error" ? "text-destructive" : "text-muted-foreground"}`}>
                {doc.status === "error" ? "오류: " : "참고: "}
                {doc.errorMessage}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
