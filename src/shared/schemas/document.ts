/**
 * 문서 컬렉션·문서 DTO (설계서 §7)
 * =============================================================================
 * 컬렉션 = 문서 묶음(예: "인사 규정", "제품 매뉴얼"). 문서 모드 검색 범위의 단위.
 * 문서 = 업로드한 파일 1개. 수집 파이프라인이 페이지 → 청크 → 색인으로 처리한다.
 */
import { z } from "zod";

/** 어떤 임베딩 모델로 만들었는지 기록이 없는 벡터 표시 */
export const UNKNOWN_EMBEDDING_MODEL = "(알 수 없음)";

/**
 * 컬렉션을 현재 임베딩 모델로 다시 색인해야 하는지
 * 기록된 모델이 다르거나, 다른 모델로 만든 벡터가 하나라도 남아 있으면 true.
 * (문서 몇 건만 새 모델로 다시 색인한 상태에서도 경고가 사라지지 않게 청크 단위로 판단한다.)
 */
export function collectionNeedsReindex(
  collection: Pick<CollectionInfo, "embeddingModelId" | "chunkEmbeddingModels">,
  currentModelId: string,
): boolean {
  if (collection.embeddingModelId && collection.embeddingModelId !== currentModelId) return true;
  return collection.chunkEmbeddingModels.some((model) => model !== currentModelId);
}

/** 업로드 가능한 확장자 (HWP 바이너리는 지원하지 않음 – HWPX로 저장 후 업로드) */
export const SUPPORTED_DOCUMENT_EXTENSIONS = [
  ".txt", ".md", ".csv", ".json", ".log",
  ".ts", ".tsx", ".js", ".jsx", ".py", ".java", ".sql", ".xml", ".html", ".css", ".yaml", ".yml",
  ".pdf", ".docx", ".xlsx", ".pptx", ".hwpx",
  ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp",
] as const;

/** POST /api/collections */
export const createCollectionSchema = z.object({
  name: z.string().trim().min(1, "이름을 입력하세요.").max(100, "100자 이하로 입력하세요."),
  description: z.string().trim().max(500, "500자 이하로 입력하세요.").default(""),
  /**
   * [Phase 3] 공유 컬렉션으로 만들지 (관리자만). false면 만든 사람의 개인 컬렉션
   * 단일 사용자 모드에서는 구분 없이 모두 관리자 것이다.
   */
  shared: z.boolean().default(false),
});

/**
 * [Phase 3] PUT /api/collections/:id/sharing – 공유 컬렉션의 읽기 권한 (관리자만)
 *  - sharedWithAll=true  : 모든 사용자가 읽기
 *  - sharedWithAll=false : grantedUserIds에 있는 사용자만 읽기
 */
export const collectionSharingSchema = z.object({
  sharedWithAll: z.boolean(),
  grantedUserIds: z.array(z.string().min(1)).max(500).default([]),
});
export type CollectionSharingInput = z.infer<typeof collectionSharingSchema>;
export type CreateCollectionInput = z.infer<typeof createCollectionSchema>;

/** PUT /api/documents/:id/pages/:pageNo – OCR 검토 후 텍스트 수정 */
export const updatePageSchema = z.object({
  text: z.string().max(200_000),
});

/**
 * 문서 처리 상태
 * - pending    : 대기열에 있음
 * - processing : 파싱·OCR·임베딩 중
 * - ready      : 검색 가능
 * - error      : 실패 (errorMessage 참고)
 */
export type DocumentStatus = "pending" | "processing" | "ready" | "error";

export interface CollectionInfo {
  id: string;
  name: string;
  description: string;
  /** [Phase 3] 소유자 (null = 공유 컬렉션) */
  ownerId: string | null;
  ownerName: string | null;
  /** [Phase 3] 공유 컬렉션을 모든 사용자에게 공개하는지 */
  sharedWithAll: boolean;
  /** [Phase 3] 공유 컬렉션 읽기 권한을 받은 사용자 */
  grantedUserIds: string[];
  /** [Phase 3] 요청한 사용자가 문서를 올리고 지울 수 있는지 */
  canWrite?: boolean;
  /**
   * 색인에 사용한 임베딩 모델 (바뀌면 재색인 필요)
   * 컬렉션의 모든 벡터가 이 모델로 만들어졌을 때만 바뀐다(재색인 도중에는 이전 모델 유지).
   */
  embeddingModelId: string | null;
  /** 벡터가 있는 청크들의 임베딩 모델 목록 (모델을 모르는 옛 청크는 UNKNOWN_EMBEDDING_MODEL) */
  chunkEmbeddingModels: string[];
  documentCount: number;
  chunkCount: number;
  createdAt: string;
}

export interface DocumentInfo {
  id: string;
  collectionId: string;
  fileName: string;
  extension: string;
  sizeBytes: number;
  sha256: string;
  status: DocumentStatus;
  /** 진행 상황 설명 (예: "OCR 3/12쪽") */
  progress: string | null;
  errorMessage: string | null;
  pageCount: number;
  /** OCR로 처리한 페이지 수 */
  ocrPageCount: number;
  /** 신뢰도가 낮아 검토가 필요한 페이지 수 */
  reviewPageCount: number;
  chunkCount: number;
  createdAt: string;
  updatedAt: string;
}

/** 페이지 1장 (OCR 검토 화면용) */
export interface PageInfo {
  pageNo: number;
  text: string;
  /** text: 문서에 있던 텍스트 / ocr: OCR 결과 / vlm: [Phase 4] VLM 보정 결과 / manual: 사람이 수정 / empty: 텍스트 없음 */
  source: "text" | "ocr" | "vlm" | "manual" | "empty";
  ocrConfidence: number | null;
  needsReview: boolean;
  /** [Phase 4] VLM 보정 후보 텍스트 (검토 화면에서 "VLM 결과 사용"으로 적용) */
  vlmText?: string | null;
  /** [Phase 4] VLM 보정 상태: done(후보만) / accepted(자동 채택) / failed */
  vlmStatus?: "done" | "accepted" | "failed" | null;
  /** [Phase 4] Tesseract 결과와 VLM 결과의 유사도 (0~1) */
  vlmSimilarity?: number | null;
  /** [Phase 4] 기울기 보정 각도(도) */
  skewDeg?: number | null;
}
