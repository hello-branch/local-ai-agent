"use client";

/**
 * OcrReview – OCR 검토 화면 (설계서 §7.4 검토 UI)
 * =============================================================================
 * 원본 페이지 이미지와 OCR 결과 텍스트를 나란히 보여 주고, 사람이 고쳐서 저장한다.
 *   - 기본은 "검토 필요" 페이지만 보여 주고, [전체 페이지]로 바꿀 수 있다.
 *   - 저장하면 해당 페이지는 검토 완료가 되고 문서가 다시 색인된다(OCR은 다시 하지 않음).
 * 넓은 화면은 좌우, 좁은 화면은 위아래로 배치한다(반응형).
 */
import { ChevronLeft, ChevronRight, LoaderCircle, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/form-controls";
import type { DocumentInfo, PageInfo } from "@/shared/schemas/document";
import { applySavedPage, useDocumentsStore } from "@/stores/documents-store";

export function OcrReview({ document, onClose }: { document: DocumentInfo; onClose: () => void }) {
  const { loadPages, savePage } = useDocumentsStore();
  const [reviewOnly, setReviewOnly] = useState(document.reviewPageCount > 0);
  const [pages, setPages] = useState<PageInfo[]>([]);
  const [index, setIndex] = useState(0);
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedPages, setSavedPages] = useState<number[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    const list = await loadPages(document.id, reviewOnly);
    setPages(list);
    setIndex(0);
    setLoading(false);
  }, [document.id, reviewOnly, loadPages]);

  useEffect(() => {
    void load();
  }, [load]);

  const page = pages[index];
  // 페이지를 옮기면 입력란을 그 페이지 텍스트로 바꾼다.
  useEffect(() => {
    setText(page?.text ?? "");
  }, [page]);

  // Esc로 닫기
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const save = async () => {
    if (!page) return;
    setSaving(true);
    const savedText = text;
    if (await savePage(document.id, page.pageNo, savedText)) {
      // 저장한 내용을 목록에도 반영해 [이전]으로 돌아와도 고친 텍스트가 보이게 한다.
      setPages((list) => applySavedPage(list, page.pageNo, savedText));
      setSavedPages((list) => [...list, page.pageNo]);
      if (index < pages.length - 1) setIndex(index + 1);
    }
    setSaving(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-stretch justify-center bg-black/50 p-0 sm:p-4" role="dialog" aria-modal="true" aria-label="OCR 검토">
      <div className="flex w-full max-w-6xl flex-col overflow-hidden bg-background sm:rounded-lg sm:border">
        {/* 머리글 */}
        <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5">
          <span className="font-semibold">OCR 검토</span>
          <span className="min-w-0 truncate text-sm text-muted-foreground">{document.fileName}</span>
          <div className="ml-auto flex items-center gap-2">
            <Button size="sm" variant={reviewOnly ? "secondary" : "outline"} onClick={() => setReviewOnly(true)}>
              검토 필요만
            </Button>
            <Button size="sm" variant={reviewOnly ? "outline" : "secondary"} onClick={() => setReviewOnly(false)}>
              전체 페이지
            </Button>
            <Button size="icon" variant="ghost" onClick={onClose} aria-label="닫기">
              <X aria-hidden />
            </Button>
          </div>
        </div>

        {loading ? (
          <div className="flex flex-1 items-center justify-center">
            <LoaderCircle className="size-6 animate-spin text-primary" aria-label="불러오는 중" />
          </div>
        ) : !page ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            {reviewOnly ? "검토가 필요한 페이지가 없습니다." : "페이지가 없습니다."}
          </div>
        ) : (
          <>
            {/* 페이지 이동 */}
            <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2 text-sm">
              <Button size="icon" variant="ghost" disabled={index === 0} onClick={() => setIndex(index - 1)} aria-label="이전 페이지">
                <ChevronLeft aria-hidden />
              </Button>
              <span>
                {page.pageNo}쪽 ({index + 1}/{pages.length})
              </span>
              <Button
                size="icon"
                variant="ghost"
                disabled={index >= pages.length - 1}
                onClick={() => setIndex(index + 1)}
                aria-label="다음 페이지"
              >
                <ChevronRight aria-hidden />
              </Button>
              <Badge variant={page.needsReview ? "warning" : "outline"}>
                {page.source === "ocr"
                  ? "OCR"
                  : page.source === "vlm"
                    ? "VLM 보정"
                    : page.source === "manual"
                      ? "사람이 수정"
                      : page.source === "empty"
                        ? "텍스트 없음"
                        : "원문 텍스트"}
                {page.ocrConfidence !== null && ` · 신뢰도 ${Math.round(page.ocrConfidence)}%`}
              </Badge>
              {/* [Phase 4] 기울기 보정 각도 */}
              {page.skewDeg != null && <Badge variant="outline">기울기 {page.skewDeg}° 보정</Badge>}
              {savedPages.includes(page.pageNo) && <Badge variant="success">저장됨</Badge>}
            </div>

            {/* 원본 이미지 ↔ 텍스트 */}
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-0 overflow-auto lg:grid-cols-2 lg:overflow-hidden">
              <div className="min-h-64 overflow-auto bg-muted/40 p-3 lg:h-full">
                {/* 서버가 렌더링한 페이지 PNG (next/image는 정적 최적화용이라 동적 API 이미지는 img 사용) */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  key={`${document.id}-${page.pageNo}`}
                  src={`/api/documents/${document.id}/pages/${page.pageNo}/image`}
                  alt={`${page.pageNo}쪽 원본`}
                  className="mx-auto max-w-full border bg-white"
                />
              </div>
              <div className="flex min-h-64 flex-col gap-2 p-3 lg:h-full">
                {/* [Phase 4] VLM 보정 후보: Tesseract와 결과가 달라 자동 채택하지 않은 경우 */}
                {page.vlmStatus === "done" && page.vlmText && (
                  <div className="space-y-1 rounded-md border border-primary/30 bg-primary/5 p-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">VLM이 다시 읽은 결과</span>
                      {page.vlmSimilarity != null && (
                        <span className="text-muted-foreground">OCR과 유사도 {Math.round(page.vlmSimilarity * 100)}%</span>
                      )}
                      <Button size="sm" variant="outline" className="ml-auto h-7" onClick={() => setText(page.vlmText ?? "")}>
                        VLM 결과 사용
                      </Button>
                    </div>
                    <p className="line-clamp-4 whitespace-pre-wrap text-muted-foreground">{page.vlmText}</p>
                    <p className="text-muted-foreground">두 결과가 다르면 원본 이미지와 대조해 맞는 쪽으로 고친 뒤 저장하세요.</p>
                  </div>
                )}
                {page.vlmStatus === "failed" && <p className="text-xs text-muted-foreground">VLM 보정에 실패한 페이지입니다. 직접 확인해 주세요.</p>}
                <Textarea
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  className="min-h-64 flex-1 font-mono text-xs"
                  aria-label={`${page.pageNo}쪽 텍스트`}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" onClick={() => void save()} disabled={saving}>
                    {saving && <LoaderCircle className="animate-spin" aria-hidden />}
                    저장하고 다음
                  </Button>
                  <span className="text-xs text-muted-foreground">저장하면 검토 완료로 표시되고 검색 색인이 다시 만들어집니다.</span>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
