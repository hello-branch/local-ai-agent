"use client";

/**
 * DocumentsView – 문서 관리 화면 (설계서 §7)
 * =============================================================================
 * 레이아웃 (반응형)
 *   ┌──────────── RuntimeBar ────────────┐
 *   │ 컬렉션 목록 + 새 컬렉션 │ 업로드 영역    │  ← md 이상: 좌우 / 미만: 위아래
 *   │                        │ 문서 목록      │
 *   └────────────────────────────────────┘
 * 처리 중인 문서가 있으면 2초마다 상태를 다시 조회한다.
 */
import { FolderOpen, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { RuntimeBar } from "@/components/runtime/runtime-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn, formatNumber } from "@/lib/utils";
import { collectionNeedsReindex, type CollectionInfo, type DocumentInfo } from "@/shared/schemas/document";
import { useDocumentsStore } from "@/stores/documents-store";
import { useRuntimeStore } from "@/stores/runtime-store";
import { useCurrentUser } from "@/components/auth/current-user";
import { CollectionForm } from "./collection-form";
import { CollectionSharing } from "./collection-sharing";
import { DocumentList } from "./document-list";
import { OcrReview } from "./ocr-review";
import { UploadZone } from "./upload-zone";

/** 현재 모델과 다른 임베딩 모델 목록 (컬렉션 기록 + 청크 기록, 중복 제거) */
function staleEmbeddingModels(collection: CollectionInfo, currentModelId: string): string[] {
  const models = [collection.embeddingModelId, ...collection.chunkEmbeddingModels].filter(
    (model): model is string => Boolean(model) && model !== currentModelId,
  );
  return [...new Set(models)];
}

export function DocumentsView() {
  const { collections, selectedId, documents, error, loadCollections, loadDocuments, select, deleteCollection, reindexCollection } =
    useDocumentsStore();
  const embedding = useRuntimeStore((state) => state.status?.embedding ?? null);
  const [reviewing, setReviewing] = useState<DocumentInfo | null>(null);

  // 처음 들어오면 컬렉션과 문서 목록을 불러온다.
  useEffect(() => {
    void loadCollections().then(() => loadDocuments());
  }, [loadCollections, loadDocuments]);

  // 처리 중인 문서가 있으면 2초마다 갱신
  const busy = documents.some((d) => d.status === "pending" || d.status === "processing");
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => {
      void loadDocuments();
      void loadCollections();
    }, 2_000);
    return () => clearInterval(timer);
  }, [busy, loadDocuments, loadCollections]);

  const selected = collections.find((c) => c.id === selectedId) ?? null;
  const { user, mode } = useCurrentUser();
  // [Phase 3] 쓰기 권한 (서버가 계산해 준 값, 없으면 쓰기 가능으로 본다 – 단일 모드)
  const writable = selected?.canWrite !== false;
  // 컬렉션의 임베딩 모델이 현재 설정과 다르거나, 다른 모델로 만든 청크가 남아 있으면 재색인 안내
  const needsReindex = Boolean(selected && embedding && collectionNeedsReindex(selected, embedding.modelId));
  // 안내 문구에 보여 줄 "현재와 다른" 모델 목록
  const staleModels = selected && embedding ? staleEmbeddingModels(selected, embedding.modelId) : [];

  return (
    <div className="flex min-h-dvh flex-col">
      <RuntimeBar />
      <main className="mx-auto grid w-full max-w-7xl flex-1 gap-4 p-4 md:grid-cols-[18rem_1fr]">
        {/* 컬렉션 */}
        <aside className="space-y-3">
          <Card>
            <CardHeader>
              <CardTitle>문서 컬렉션</CardTitle>
              <CardDescription>채팅의 문서 모드에서 검색 범위로 선택할 수 있습니다.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-1">
              {collections.length === 0 && <p className="text-xs text-muted-foreground">컬렉션이 없습니다. 아래에서 만드세요.</p>}
              {collections.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => select(c.id)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-muted",
                    c.id === selectedId && "bg-secondary text-secondary-foreground",
                  )}
                >
                  <FolderOpen className="size-4 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                  {mode === "multi" && c.ownerId === null && <Badge variant="outline">공유</Badge>}
                  <span className="text-xs text-muted-foreground">{c.documentCount}</span>
                </button>
              ))}
            </CardContent>
          </Card>
          <Card>
            <CardContent className="pt-4">
              <CollectionForm />
            </CardContent>
          </Card>
        </aside>

        {/* 문서 */}
        <section className="min-w-0 space-y-3">
          {error && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>
          )}
          {selected ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-lg font-semibold">{selected.name}</h1>
                {selected.description && <span className="text-sm text-muted-foreground">{selected.description}</span>}
                <Badge variant="outline">청크 {formatNumber(selected.chunkCount)}</Badge>
                {!writable && <Badge variant="secondary">읽기 전용</Badge>}
                {writable && (
                <div className="ml-auto flex gap-1">
                  <Button size="sm" variant="outline" onClick={() => void reindexCollection(selected.id)} title="임베딩 모델을 바꾼 뒤 사용">
                    <RefreshCw aria-hidden />
                    전체 재색인
                  </Button>
                  <Button size="sm" variant="ghost" className="text-destructive" onClick={() => void deleteCollection(selected.id)}>
                    <Trash2 aria-hidden />
                    컬렉션 삭제
                  </Button>
                </div>
                )}
              </div>
              {needsReindex && (
                <div className="rounded-md border border-warning bg-warning/10 px-3 py-2 text-sm">
                  이 컬렉션에 다른 임베딩 모델({staleModels.join(", ")})로 색인된 문서가 있습니다. 그 문서들은 의미 검색에서 제외되므로 [전체 재색인]을 실행하세요.
                </div>
              )}
              {mode === "multi" && user.role === "admin" && selected.ownerId === null && (
                <CollectionSharing collection={selected} onSaved={() => void loadCollections()} />
              )}
              {writable && <UploadZone disabled={false} />}
              <DocumentList onReview={setReviewing} readOnly={!writable} />
            </>
          ) : (
            <p className="py-10 text-center text-sm text-muted-foreground">왼쪽에서 컬렉션을 선택하거나 새로 만드세요.</p>
          )}
        </section>
      </main>
      {reviewing && <OcrReview document={reviewing} onClose={() => setReviewing(null)} />}
    </div>
  );
}
