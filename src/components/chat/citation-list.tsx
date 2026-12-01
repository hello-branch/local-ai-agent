"use client";

/**
 * CitationList – 답변의 출처 목록 (설계서 §7.3 인용)
 * =============================================================================
 * 답변에 쓰인 [n] 번호마다 문서명·컬렉션·쪽수와 본문 미리보기를 보여 준다.
 * OCR로 얻은 내용은 "OCR 신뢰도 n%"를 함께 표시해 원문 확인이 필요함을 알린다.
 */
import { FileText } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { Citation } from "@/shared/types/agent-events";

export function CitationList({ citations }: { citations: Citation[] }) {
  if (citations.length === 0) return null;
  return (
    <div className="rounded-md border bg-muted/30 px-3 py-2 text-xs">
      <div className="mb-1.5 font-medium text-muted-foreground">출처</div>
      <ol className="space-y-1.5">
        {citations.map((c) => (
          <li key={c.n}>
            <details>
              <summary className="flex cursor-pointer list-none flex-wrap items-center gap-1.5">
                <span className="font-mono text-primary">[{c.n}]</span>
                <FileText className="size-3.5 text-muted-foreground" aria-hidden />
                <span className="font-medium">{c.documentName}</span>
                <span className="text-muted-foreground">
                  {c.collectionName} · {c.pageFrom === c.pageTo ? `${c.pageFrom}쪽` : `${c.pageFrom}~${c.pageTo}쪽`}
                </span>
                {c.ocr && (
                  <Badge variant="warning">OCR{c.ocrConfidence !== null ? ` 신뢰도 ${Math.round(c.ocrConfidence)}%` : ""}</Badge>
                )}
              </summary>
              <p className="mt-1 whitespace-pre-wrap rounded bg-card p-2 text-muted-foreground">{c.preview}…</p>
            </details>
          </li>
        ))}
      </ol>
    </div>
  );
}
