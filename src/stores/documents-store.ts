/**
 * 문서 상태 스토어 (Zustand) – 컬렉션·문서·OCR 검토
 * =============================================================================
 * 문서 화면(/documents)과 채팅 입력란의 컬렉션 선택이 함께 쓴다.
 * 문서 처리(파싱·OCR·색인)는 서버 백그라운드에서 진행되므로,
 * 처리 중인 문서가 있으면 화면이 2초 간격으로 다시 조회한다(DocumentsView).
 */
import { create } from "zustand";
import { ApiClientError, fetchApi } from "@/lib/api-client";
import type { ApiResponse } from "@/shared/types/api";
import type { CollectionInfo, CreateCollectionInput, DocumentInfo, PageInfo } from "@/shared/schemas/document";

/** 업로드 결과 (파일별) */
export type UploadResult = { fileName: string; ok: true; document: DocumentInfo } | { fileName: string; ok: false; error: string };

interface DocumentsState {
  collections: CollectionInfo[];
  /** 선택한 컬렉션 ID */
  selectedId: string | null;
  documents: DocumentInfo[];
  error: string | null;
  /** 마지막 업로드 결과 (실패 파일 안내용) */
  lastUpload: UploadResult[];
  uploading: boolean;

  loadCollections: () => Promise<void>;
  select: (id: string | null) => void;
  createCollection: (input: CreateCollectionInput) => Promise<boolean>;
  deleteCollection: (id: string) => Promise<void>;
  reindexCollection: (id: string) => Promise<void>;
  loadDocuments: () => Promise<void>;
  upload: (files: File[]) => Promise<void>;
  deleteDocument: (id: string) => Promise<void>;
  reindexDocument: (id: string, reparse: boolean) => Promise<void>;
  loadPages: (documentId: string, reviewOnly: boolean) => Promise<PageInfo[]>;
  savePage: (documentId: string, pageNo: number, text: string) => Promise<boolean>;
}

/**
 * OCR 검토 저장 성공 후 화면의 페이지 목록 갱신 (서버 updatePageText와 같은 규칙)
 * 갱신하지 않으면 [이전]으로 돌아갔을 때 옛 OCR 텍스트가 다시 채워져, 다시 저장하면 사람의 수정을 덮어쓴다.
 */
export function applySavedPage(pages: PageInfo[], pageNo: number, text: string): PageInfo[] {
  return pages.map((p) => (p.pageNo === pageNo ? { ...p, text, source: "manual", needsReview: false } : p));
}

const toMessage =(error: unknown) => (error instanceof ApiClientError ? error.message : String(error));

/** 파일 1개 업로드. 요청 자체가 실패해도 예외 대신 실패 결과로 돌려준다. */
async function uploadOne(collectionId: string, file: File): Promise<UploadResult[]> {
  try {
    // multipart 업로드는 fetchApi(JSON 헤더 고정) 대신 직접 보낸다.
    const form = new FormData();
    form.set("collectionId", collectionId);
    form.append("files", file);
    const response = await fetch("/api/documents", { method: "POST", body: form });
    const payload = (await response.json()) as ApiResponse<UploadResult[]>;
    if (!payload.success) return [{ fileName: file.name, ok: false, error: payload.error.message }];
    return payload.data;
  } catch (error) {
    return [{ fileName: file.name, ok: false, error: toMessage(error) }];
  }
}

export const useDocumentsStore = create<DocumentsState>((set, get) => {
  /** 오류를 잡아 화면 메시지로 남기는 공통 처리 */
  const guard = async <T>(work: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      const result = await work();
      set({ error: null });
      return result;
    } catch (error) {
      set({ error: toMessage(error) });
      return fallback;
    }
  };

  return {
    collections: [],
    selectedId: null,
    documents: [],
    error: null,
    lastUpload: [],
    uploading: false,

    loadCollections: () =>
      guard(async () => {
        const collections = await fetchApi<CollectionInfo[]>("/api/collections");
        const selectedId = get().selectedId;
        set({
          collections,
          // 선택한 컬렉션이 없거나 지워졌으면 첫 컬렉션 선택
          selectedId: collections.some((c) => c.id === selectedId) ? selectedId : (collections[0]?.id ?? null),
        });
      }, undefined),

    select: (id) => {
      set({ selectedId: id, documents: [], lastUpload: [] });
      void get().loadDocuments();
    },

    createCollection: (input) =>
      guard(async () => {
        const created = await fetchApi<CollectionInfo>("/api/collections", { method: "POST", body: JSON.stringify(input) });
        await get().loadCollections();
        get().select(created.id);
        return true;
      }, false),

    deleteCollection: (id) =>
      guard(async () => {
        await fetchApi(`/api/collections/${id}`, { method: "DELETE" });
        await get().loadCollections();
        await get().loadDocuments();
      }, undefined),

    reindexCollection: (id) =>
      guard(async () => {
        await fetchApi(`/api/collections/${id}/reindex`, { method: "POST" });
        await get().loadDocuments();
      }, undefined),

    loadDocuments: () =>
      guard(async () => {
        const id = get().selectedId;
        if (!id) {
          set({ documents: [] });
          return;
        }
        set({ documents: await fetchApi<DocumentInfo[]>(`/api/documents?collectionId=${encodeURIComponent(id)}`) });
      }, undefined),

    upload: async (files) => {
      const id = get().selectedId;
      if (!id || files.length === 0) return;
      set({ uploading: true, lastUpload: [] });
      await guard(async () => {
        // 파일마다 따로 보낸다: 서버가 요청 하나를 통째로 메모리에 올리므로 여러 큰 파일을 한 번에 보내지 않는다.
        // 한 파일이 실패(크기 초과 등)해도 나머지는 계속 올리고, 결과를 파일별로 모은다.
        const results: UploadResult[] = [];
        for (const file of files) {
          results.push(...(await uploadOne(id, file)));
          set({ lastUpload: [...results] });
        }
        await get().loadDocuments();
        await get().loadCollections();
      }, undefined);
      set({ uploading: false });
    },

    deleteDocument: (id) =>
      guard(async () => {
        await fetchApi(`/api/documents/${id}`, { method: "DELETE" });
        await get().loadDocuments();
        await get().loadCollections();
      }, undefined),

    reindexDocument: (id, reparse) =>
      guard(async () => {
        await fetchApi(`/api/documents/${id}/reindex`, { method: "POST", body: JSON.stringify({ reparse }) });
        await get().loadDocuments();
      }, undefined),

    loadPages: (documentId, reviewOnly) =>
      guard(() => fetchApi<PageInfo[]>(`/api/documents/${documentId}/pages${reviewOnly ? "?review=1" : ""}`), []),

    savePage: (documentId, pageNo, text) =>
      guard(async () => {
        await fetchApi(`/api/documents/${documentId}/pages/${pageNo}`, { method: "PUT", body: JSON.stringify({ text }) });
        await get().loadDocuments();
        return true;
      }, false),
  };
});
