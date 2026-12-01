/**
 * DocumentRepository – 컬렉션·문서·페이지·청크 저장소 (SQLite)
 * =============================================================================
 * 레이어드 아키텍처의 Repository 계층. SQL은 모두 이 파일에만 둔다.
 * 여러 테이블을 함께 바꾸는 작업(청크 교체, 페이지 교체)은 트랜잭션으로 처리한다.
 *
 * DB 행(row)은 snake_case, 앱 객체는 camelCase로 변환해 돌려준다.
 */
import {
  UNKNOWN_EMBEDDING_MODEL,
  type CollectionInfo,
  type DocumentInfo,
  type DocumentStatus,
  type PageInfo,
} from "@/shared/schemas/document";
import type { AppDatabase } from "../db/database";

// ---- DB 행 형식 --------------------------------------------------------------

interface CollectionRow {
  id: string;
  name: string;
  description: string;
  owner_id: string | null;
  owner_name: string | null;
  shared_with_all: number;
  grants: string | null;
  embedding_model_id: string | null;
  embedding_dims: number | null;
  created_at: string;
  /** 벡터가 있는 청크의 임베딩 모델 목록 (구분자 char(31), 모델을 모르는 청크는 빈 문자열) */
  chunk_models: string | null;
  document_count: number;
  chunk_count: number;
}

interface DocumentRow {
  id: string;
  collection_id: string;
  file_name: string;
  extension: string;
  size_bytes: number;
  sha256: string;
  stored_path: string;
  status: DocumentStatus;
  progress: string | null;
  error_message: string | null;
  page_count: number;
  created_at: string;
  updated_at: string;
  ocr_page_count: number;
  review_page_count: number;
  chunk_count: number;
}

interface PageRow {
  page_no: number;
  text: string;
  source: PageInfo["source"];
  ocr_confidence: number | null;
  needs_review: number;
  vlm_text: string | null;
  vlm_status: PageInfo["vlmStatus"];
  vlm_similarity: number | null;
  skew_deg: number | null;
}

/** [Phase 4] VLM 보정 대상 페이지 */
export interface VlmCandidate {
  documentId: string;
  pageNo: number;
  text: string;
  ocrConfidence: number | null;
}

/** [Phase 4] VLM 보정 현황 */
export interface VlmCounts {
  /** 보정 대기 (검토 필요 + 아직 VLM 처리 안 함) */
  pending: number;
  /** 후보만 만든 페이지 (사람 검토 필요) */
  done: number;
  /** 자동 채택된 페이지 */
  accepted: number;
  failed: number;
}

/** 검색 결과·인용에 쓰는 청크 상세 */
export interface ChunkRecord {
  id: number;
  documentId: string;
  collectionId: string;
  chunkIndex: number;
  pageFrom: number;
  pageTo: number;
  heading: string;
  text: string;
  ocr: boolean;
  ocrConfidence: number | null;
  documentName: string;
  collectionName: string;
}

interface ChunkRow {
  id: number;
  document_id: string;
  collection_id: string;
  chunk_index: number;
  page_from: number;
  page_to: number;
  heading: string;
  text: string;
  ocr: number;
  ocr_confidence: number | null;
  file_name: string;
  collection_name: string;
}

/** 새로 저장할 청크 */
export interface NewChunk {
  chunkIndex: number;
  pageFrom: number;
  pageTo: number;
  heading: string;
  text: string;
  ocr: boolean;
  ocrConfidence: number | null;
  /** 정규화된 임베딩 (없으면 null) */
  embedding: Float32Array | null;
}

/** 새로 저장할 페이지 */
export interface NewPage {
  pageNo: number;
  text: string;
  source: PageInfo["source"];
  ocrConfidence: number | null;
  needsReview: boolean;
  /** [Phase 4] 기울기 보정 각도 */
  skewDeg?: number | null;
}

/** 내부 전용: 문서 원본 경로 포함 */
export interface StoredDocument extends DocumentInfo {
  storedPath: string;
}

// ---- 변환 도우미 ----------------------------------------------------------------

/** node:sqlite 결과 행을 지정한 형식으로 변환 (SQL에서 열 이름·형식을 보장) */
function rows<T>(value: unknown[]): T[] {
  return value as T[];
}

/** chunk_models 구분자 (모델 ID에 쉼표가 들어가도 안전하도록 제어 문자 사용) */
const CHUNK_MODEL_SEPARATOR = "";

const toCollection = (row: CollectionRow): CollectionInfo => ({
  id: row.id,
  name: row.name,
  description: row.description,
  ownerId: row.owner_id,
  ownerName: row.owner_name,
  sharedWithAll: Number(row.shared_with_all) === 1,
  grantedUserIds: row.grants ? row.grants.split(",") : [],
  embeddingModelId: row.embedding_model_id,
  chunkEmbeddingModels: row.chunk_models
    ? row.chunk_models.split(CHUNK_MODEL_SEPARATOR).map((m) => (m === "" ? UNKNOWN_EMBEDDING_MODEL : m))
    : [],
  documentCount: Number(row.document_count),
  chunkCount: Number(row.chunk_count),
  createdAt: row.created_at,
});

const toDocument = (row: DocumentRow): StoredDocument => ({
  id: row.id,
  collectionId: row.collection_id,
  fileName: row.file_name,
  extension: row.extension,
  sizeBytes: Number(row.size_bytes),
  sha256: row.sha256,
  storedPath: row.stored_path,
  status: row.status,
  progress: row.progress,
  errorMessage: row.error_message,
  pageCount: Number(row.page_count),
  ocrPageCount: Number(row.ocr_page_count),
  reviewPageCount: Number(row.review_page_count),
  chunkCount: Number(row.chunk_count),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toChunk = (row: ChunkRow): ChunkRecord => ({
  id: Number(row.id),
  documentId: row.document_id,
  collectionId: row.collection_id,
  chunkIndex: Number(row.chunk_index),
  pageFrom: Number(row.page_from),
  pageTo: Number(row.page_to),
  heading: row.heading,
  text: row.text,
  ocr: Number(row.ocr) === 1,
  ocrConfidence: row.ocr_confidence,
  documentName: row.file_name,
  collectionName: row.collection_name,
});

/** Float32Array ↔ BLOB 변환 */
export function vectorToBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}
export function blobToVector(blob: Uint8Array): Float32Array {
  // byteOffset이 4의 배수가 아닐 수 있어 복사본으로 만든다.
  return new Float32Array(blob.slice().buffer);
}

/** 컬렉션 임베딩 행렬 (벡터 검색 캐시용, loadEmbeddingMatrix 결과) */
export interface EmbeddingMatrix {
  /** 벡터 차원 (벡터가 없으면 0) */
  dim: number;
  /** 행 순서대로의 청크 ID (ids[r] ↔ data[r*dim … r*dim+dim-1]) */
  ids: number[];
  /** n × dim 행 우선 연속 배열 */
  data: Float32Array;
  /** 차원이 달라 건너뛴 행 수 */
  skipped: number;
}

/** IN (?, ?, …) 자리표시자 */
const placeholders = (count: number) => Array.from({ length: count }, () => "?").join(", ");

const DOCUMENT_SELECT = `
  SELECT d.*,
    (SELECT count(*) FROM pages p WHERE p.document_id = d.id AND p.source IN ('ocr', 'vlm')) AS ocr_page_count,
    (SELECT count(*) FROM pages p WHERE p.document_id = d.id AND p.needs_review = 1) AS review_page_count,
    (SELECT count(*) FROM chunks c WHERE c.document_id = d.id) AS chunk_count
  FROM documents d`;

const CHUNK_SELECT = `
  SELECT c.id, c.document_id, c.collection_id, c.chunk_index, c.page_from, c.page_to, c.heading, c.text,
         c.ocr, c.ocr_confidence, d.file_name, col.name AS collection_name
  FROM chunks c
  JOIN documents d ON d.id = c.document_id
  JOIN collections col ON col.id = c.collection_id`;

export class DocumentRepository {
  constructor(private readonly database: AppDatabase) {}

  private get db() {
    return this.database.db;
  }

  // ---------------------------------------------------------------------------
  // 컬렉션
  // ---------------------------------------------------------------------------

  listCollections(): CollectionInfo[] {
    const result = this.db
      .prepare(
        `SELECT col.*, u.username AS owner_name,
           (SELECT count(*) FROM documents d WHERE d.collection_id = col.id) AS document_count,
           (SELECT count(*) FROM chunks c WHERE c.collection_id = col.id) AS chunk_count,
           (SELECT group_concat(g.user_id) FROM collection_grants g WHERE g.collection_id = col.id) AS grants,
           (SELECT group_concat(m.model, char(31)) FROM (
              SELECT DISTINCT COALESCE(c.embedding_model, '') AS model FROM chunks c
              WHERE c.collection_id = col.id AND c.embedding IS NOT NULL
            ) m) AS chunk_models
         FROM collections col LEFT JOIN users u ON u.id = col.owner_id ORDER BY col.created_at`,
      )
      .all();
    return rows<CollectionRow>(result).map(toCollection);
  }

  getCollection(id: string): CollectionInfo | null {
    return this.listCollections().find((c) => c.id === id) ?? null;
  }

  findCollectionByName(name: string): CollectionInfo | null {
    return this.listCollections().find((c) => c.name === name) ?? null;
  }

  createCollection(input: { id: string; name: string; description: string; ownerId: string | null }): void {
    this.db
      .prepare("INSERT INTO collections (id, name, description, owner_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(input.id, input.name, input.description, input.ownerId, new Date().toISOString());
  }

  /** [Phase 3] 공유 컬렉션 읽기 권한 교체 (트랜잭션) */
  setCollectionSharing(id: string, sharedWithAll: boolean, grantedUserIds: string[]): void {
    this.database.transaction(() => {
      this.db.prepare("UPDATE collections SET shared_with_all = ? WHERE id = ?").run(sharedWithAll ? 1 : 0, id);
      this.db.prepare("DELETE FROM collection_grants WHERE collection_id = ?").run(id);
      const insert = this.db.prepare("INSERT OR IGNORE INTO collection_grants (collection_id, user_id) VALUES (?, ?)");
      for (const userId of grantedUserIds) insert.run(id, userId);
    });
  }

  /** 컬렉션 삭제 (문서·페이지·청크는 외래 키 CASCADE로 함께 삭제) */
  deleteCollection(id: string): void {
    this.db.prepare("DELETE FROM collections WHERE id = ?").run(id);
  }

  /** 컬렉션 색인에 쓴 임베딩 모델 기록 */
  setCollectionEmbedding(id: string, modelId: string | null, dims: number | null): void {
    this.db.prepare("UPDATE collections SET embedding_model_id = ?, embedding_dims = ? WHERE id = ?").run(modelId, dims, id);
  }

  // ---------------------------------------------------------------------------
  // 문서
  // ---------------------------------------------------------------------------

  listDocuments(collectionId?: string): StoredDocument[] {
    const sql = collectionId
      ? `${DOCUMENT_SELECT} WHERE d.collection_id = ? ORDER BY d.created_at DESC`
      : `${DOCUMENT_SELECT} ORDER BY d.created_at DESC`;
    const result = collectionId ? this.db.prepare(sql).all(collectionId) : this.db.prepare(sql).all();
    return rows<DocumentRow>(result).map(toDocument);
  }

  getDocument(id: string): StoredDocument | null {
    const row = this.db.prepare(`${DOCUMENT_SELECT} WHERE d.id = ?`).get(id);
    return row ? toDocument(row as unknown as DocumentRow) : null;
  }

  findDocumentBySha(collectionId: string, sha256: string): StoredDocument | null {
    const row = this.db.prepare(`${DOCUMENT_SELECT} WHERE d.collection_id = ? AND d.sha256 = ?`).get(collectionId, sha256);
    return row ? toDocument(row as unknown as DocumentRow) : null;
  }

  createDocument(input: {
    id: string;
    collectionId: string;
    fileName: string;
    extension: string;
    sizeBytes: number;
    sha256: string;
    storedPath: string;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO documents (id, collection_id, file_name, extension, size_bytes, sha256, stored_path, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(input.id, input.collectionId, input.fileName, input.extension, input.sizeBytes, input.sha256, input.storedPath, now, now);
  }

  updateStatus(id: string, status: DocumentStatus, progress: string | null, errorMessage: string | null = null): void {
    this.db
      .prepare("UPDATE documents SET status = ?, progress = ?, error_message = ?, updated_at = ? WHERE id = ?")
      .run(status, progress, errorMessage, new Date().toISOString(), id);
  }

  /** 진행 상황 문구만 갱신 (OCR 페이지 진행 등) */
  updateProgress(id: string, progress: string): void {
    this.db.prepare("UPDATE documents SET progress = ?, updated_at = ? WHERE id = ?").run(progress, new Date().toISOString(), id);
  }

  deleteDocument(id: string): void {
    this.db.prepare("DELETE FROM documents WHERE id = ?").run(id);
  }

  /** 처리 중 서버가 꺼져 pending/processing으로 남은 문서 목록 (재시작 시 다시 처리) */
  listUnfinishedDocuments(): StoredDocument[] {
    return rows<DocumentRow>(this.db.prepare(`${DOCUMENT_SELECT} WHERE d.status IN ('pending', 'processing')`).all()).map(
      toDocument,
    );
  }

  // ---------------------------------------------------------------------------
  // 페이지
  // ---------------------------------------------------------------------------

  /** 문서의 페이지 전체 교체 (트랜잭션) */
  replacePages(documentId: string, pages: NewPage[]): void {
    this.database.transaction(() => {
      this.db.prepare("DELETE FROM pages WHERE document_id = ?").run(documentId);
      const insert = this.db.prepare(
        "INSERT INTO pages (document_id, page_no, text, source, ocr_confidence, needs_review, skew_deg) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const page of pages) {
        insert.run(documentId, page.pageNo, page.text, page.source, page.ocrConfidence, page.needsReview ? 1 : 0, page.skewDeg ?? null);
      }
      this.db.prepare("UPDATE documents SET page_count = ?, updated_at = ? WHERE id = ?").run(pages.length, new Date().toISOString(), documentId);
    });
  }

  getPages(documentId: string, reviewOnly = false): PageInfo[] {
    const sql = `SELECT page_no, text, source, ocr_confidence, needs_review, vlm_text, vlm_status, vlm_similarity, skew_deg
                 FROM pages WHERE document_id = ?
                 ${reviewOnly ? "AND needs_review = 1" : ""} ORDER BY page_no`;
    return rows<PageRow>(this.db.prepare(sql).all(documentId)).map((row) => ({
      pageNo: Number(row.page_no),
      text: row.text,
      source: row.source,
      ocrConfidence: row.ocr_confidence,
      needsReview: Number(row.needs_review) === 1,
      vlmText: row.vlm_text,
      vlmStatus: row.vlm_status,
      vlmSimilarity: row.vlm_similarity,
      skewDeg: row.skew_deg,
    }));
  }

  // ---------------------------------------------------------------------------
  // [Phase 4] VLM 보정
  // ---------------------------------------------------------------------------

  /**
   * VLM 보정 대상: OCR 결과가 "검토 필요"이고 아직 VLM으로 읽지 않은 페이지 (처리 완료 문서만)
   * 오래된 문서부터 처리한다.
   */
  listVlmCandidates(limit: number): VlmCandidate[] {
    const sql = `SELECT p.document_id, p.page_no, p.text, p.ocr_confidence
                 FROM pages p JOIN documents d ON d.id = p.document_id
                 WHERE p.source = 'ocr' AND p.needs_review = 1 AND p.vlm_status IS NULL AND d.status = 'ready'
                 ORDER BY d.created_at, p.page_no LIMIT ?`;
    return rows<{ document_id: string; page_no: number; text: string; ocr_confidence: number | null }>(
      this.db.prepare(sql).all(limit),
    ).map((row) => ({
      documentId: row.document_id,
      pageNo: Number(row.page_no),
      text: row.text,
      ocrConfidence: row.ocr_confidence,
    }));
  }

  /** [Phase 4] 문서 처리·OCR 현황 (대시보드) */
  ocrOverview(): { documents: Record<string, number>; ocrPages: number; reviewPages: number; deskewedPages: number } {
    const docs = this.db.prepare("SELECT status, count(*) AS n FROM documents GROUP BY status").all() as unknown as {
      status: string;
      n: number;
    }[];
    const pages = this.db
      .prepare(
        `SELECT
           sum(CASE WHEN source IN ('ocr', 'vlm') THEN 1 ELSE 0 END) AS ocr_pages,
           sum(CASE WHEN needs_review = 1 THEN 1 ELSE 0 END) AS review_pages,
           sum(CASE WHEN skew_deg IS NOT NULL THEN 1 ELSE 0 END) AS deskewed_pages
         FROM pages`,
      )
      .get() as Record<string, number | null> | undefined;
    return {
      documents: Object.fromEntries(docs.map((d) => [d.status, Number(d.n)])),
      ocrPages: Number(pages?.ocr_pages ?? 0),
      reviewPages: Number(pages?.review_pages ?? 0),
      deskewedPages: Number(pages?.deskewed_pages ?? 0),
    };
  }

  /** VLM 보정 현황 */
  countVlm(): VlmCounts {
    const row = this.db
      .prepare(
        `SELECT
           sum(CASE WHEN p.source = 'ocr' AND p.needs_review = 1 AND p.vlm_status IS NULL AND d.status = 'ready' THEN 1 ELSE 0 END) AS pending,
           sum(CASE WHEN p.vlm_status = 'done' THEN 1 ELSE 0 END) AS done,
           sum(CASE WHEN p.vlm_status = 'accepted' THEN 1 ELSE 0 END) AS accepted,
           sum(CASE WHEN p.vlm_status = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM pages p JOIN documents d ON d.id = p.document_id`,
      )
      .get() as Record<string, number | null> | undefined;
    return {
      pending: Number(row?.pending ?? 0),
      done: Number(row?.done ?? 0),
      accepted: Number(row?.accepted ?? 0),
      failed: Number(row?.failed ?? 0),
    };
  }

  /**
   * VLM 보정 결과 저장
   * - accepted: 본문을 VLM 결과로 바꾸고 source='vlm', "검토 필요" 해제
   * - done    : 후보 텍스트만 저장 (검토 화면에서 사람이 판단)
   * - failed  : 실패 표시 (다시 시도하지 않음. 문서를 다시 처리하면 초기화됨)
   *
   * VLM은 페이지당 수십 초가 걸리므로 그 사이 사람이 검토 화면에서 고쳤을 수 있다(source='manual').
   * 그래서 "아직 OCR 결과 그대로이고 VLM 처리 전인 페이지"에만 반영한다.
   * expectedText를 주면 VLM에 보낸 시점의 OCR 텍스트와 같을 때만 반영한다(그 사이 재OCR 등으로 바뀐 경우 제외).
   * @returns 실제로 반영했으면 true, 조건이 맞지 않아 건너뛰었으면 false
   */
  setVlmResult(
    documentId: string,
    pageNo: number,
    result: { status: "done" | "accepted" | "failed"; text: string | null; similarity: number | null },
    expectedText?: string,
  ): boolean {
    const accepted = result.status === "accepted" ? 1 : 0;
    const checkText = expectedText === undefined ? 0 : 1;
    const changed = this.db
      .prepare(
        `UPDATE pages SET vlm_text = ?, vlm_status = ?, vlm_similarity = ?, vlm_checked_at = ?,
           text = CASE WHEN ? = 1 THEN ? ELSE text END,
           source = CASE WHEN ? = 1 THEN 'vlm' ELSE source END,
           needs_review = CASE WHEN ? = 1 THEN 0 ELSE needs_review END
         WHERE document_id = ? AND page_no = ?
           AND source = 'ocr' AND vlm_status IS NULL
           AND (? = 0 OR text = ?)`,
      )
      .run(
        result.text,
        result.status,
        result.similarity,
        new Date().toISOString(),
        accepted,
        result.text ?? "",
        accepted,
        accepted,
        documentId,
        pageNo,
        checkText,
        expectedText ?? "",
      );
    return Number(changed.changes) > 0;
  }

  /** 사람이 검토·수정한 페이지 저장 (검토 완료 처리) */
  updatePageText(documentId: string, pageNo: number, text: string): boolean {
    const result = this.db
      .prepare("UPDATE pages SET text = ?, source = 'manual', needs_review = 0 WHERE document_id = ? AND page_no = ?")
      .run(text, documentId, pageNo);
    return Number(result.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // 청크
  // ---------------------------------------------------------------------------

  /**
   * 문서의 청크 전체 교체 (트랜잭션: 실패하면 기존 색인 유지)
   * @param embeddingModel 벡터를 만든 임베딩 모델 ID. 벡터가 있는 청크에만 기록한다.
   */
  replaceChunks(documentId: string, collectionId: string, chunks: NewChunk[], embeddingModel: string | null = null): void {
    this.database.transaction(() => {
      this.db.prepare("DELETE FROM chunks WHERE document_id = ?").run(documentId);
      const insert = this.db.prepare(
        `INSERT INTO chunks (document_id, collection_id, chunk_index, page_from, page_to, heading, text, ocr, ocr_confidence, embedding, embedding_model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const chunk of chunks) {
        insert.run(
          documentId,
          collectionId,
          chunk.chunkIndex,
          chunk.pageFrom,
          chunk.pageTo,
          chunk.heading,
          chunk.text,
          chunk.ocr ? 1 : 0,
          chunk.ocrConfidence,
          chunk.embedding ? vectorToBlob(chunk.embedding) : null,
          chunk.embedding ? embeddingModel : null,
        );
      }
    });
  }

  getChunks(ids: number[]): ChunkRecord[] {
    if (ids.length === 0) return [];
    const result = this.db.prepare(`${CHUNK_SELECT} WHERE c.id IN (${placeholders(ids.length)})`).all(...ids);
    return rows<ChunkRow>(result).map(toChunk);
  }

  /** 같은 문서에서 앞뒤로 radius개 청크 (get_document_section용) */
  getNeighborChunks(documentId: string, chunkIndex: number, radius: number): ChunkRecord[] {
    const result = this.db
      .prepare(`${CHUNK_SELECT} WHERE c.document_id = ? AND c.chunk_index BETWEEN ? AND ? ORDER BY c.chunk_index`)
      .all(documentId, chunkIndex - radius, chunkIndex + radius);
    return rows<ChunkRow>(result).map(toChunk);
  }

  /**
   * 전문 검색 (FTS5 MATCH). bm25 점수가 낮을수록 관련도가 높다.
   * @param table      chunks_fts_word 또는 chunks_fts_tri
   * @param matchQuery FTS5 질의 문자열 (SearchService가 안전하게 만든 것)
   */
  fullTextSearch(
    table: "chunks_fts_word" | "chunks_fts_tri",
    matchQuery: string,
    collectionIds: string[],
    limit: number,
  ): { id: number; score: number }[] {
    if (!matchQuery || collectionIds.length === 0) return [];
    const result = this.db
      .prepare(
        `SELECT c.id AS id, bm25(${table}) AS score
         FROM ${table} JOIN chunks c ON c.id = ${table}.rowid
         WHERE ${table} MATCH ? AND c.collection_id IN (${placeholders(collectionIds.length)})
         ORDER BY score LIMIT ?`,
      )
      .all(matchQuery, ...collectionIds, limit);
    return rows<{ id: number; score: number }>(result).map((r) => ({ id: Number(r.id), score: Number(r.score) }));
  }

  /**
   * 컬렉션들의 임베딩 로드 (벡터 검색 캐시용)
   * 다른 모델로 만든 벡터는 차원이 같아도 의미 공간이 달라 섞으면 안 되므로, 지정한 모델의 벡터만 읽는다.
   */
  loadEmbeddings(
    collectionIds: string[],
    embeddingModel: string,
  ): { id: number; collectionId: string; vector: Float32Array }[] {
    if (collectionIds.length === 0) return [];
    const result = this.db
      .prepare(
        `SELECT id, collection_id, embedding FROM chunks
         WHERE embedding IS NOT NULL AND embedding_model = ? AND collection_id IN (${placeholders(collectionIds.length)})`,
      )
      .all(embeddingModel, ...collectionIds);
    return rows<{ id: number; collection_id: string; embedding: Uint8Array }>(result).map((row) => ({
      id: Number(row.id),
      collectionId: row.collection_id,
      vector: blobToVector(row.embedding),
    }));
  }

  /**
   * 컬렉션 하나의 임베딩을 연속된 행렬(n × dim, 행 우선)로 읽는다. (벡터 검색 캐시용)
   * 청크마다 Float32Array를 따로 만들면 객체 수가 많아져 GC 부담과 메모리 단편화가 커지고,
   * 내적 계산 때 캐시 지역성도 나빠진다. 한 덩어리 버퍼에 담아 검색 루프를 단순·고속으로 만든다.
   *
   * - 지정한 모델의 벡터만 읽는다(다른 모델 벡터는 의미 공간이 달라 섞으면 안 됨).
   * - 차원은 가장 많은 행의 차원으로 정하고, 다른 차원(손상·과거 데이터)의 행은 건너뛴다.
   *   모델로 거른 뒤라 정상이라면 일어나지 않지만, 한 행 때문에 행렬 전체가 어긋나지 않게 하는 안전장치다.
   */
  loadEmbeddingMatrix(collectionId: string, embeddingModel: string): EmbeddingMatrix {
    const result = this.db
      .prepare(
        `SELECT id, embedding FROM chunks
         WHERE embedding IS NOT NULL AND embedding_model = ? AND collection_id = ?`,
      )
      .all(embeddingModel, collectionId);
    const list = rows<{ id: number; embedding: Uint8Array }>(result);

    // 1) 차원 결정: 4바이트 배수인 BLOB 중 가장 흔한 차원
    const dimCounts = new Map<number, number>();
    for (const row of list) {
      const bytes = row.embedding.byteLength;
      if (bytes === 0 || bytes % 4 !== 0) continue;
      dimCounts.set(bytes / 4, (dimCounts.get(bytes / 4) ?? 0) + 1);
    }
    let dim = 0;
    let best = 0;
    for (const [candidate, count] of dimCounts) {
      if (count > best) {
        dim = candidate;
        best = count;
      }
    }
    if (dim === 0) return { dim: 0, ids: [], data: new Float32Array(0), skipped: list.length };

    // 2) 행렬 채우기: BLOB은 정렬(4바이트 경계)이 보장되지 않으므로 바이트 단위로 복사한다.
    const data = new Float32Array(best * dim);
    const bytesView = new Uint8Array(data.buffer);
    const ids: number[] = [];
    for (const row of list) {
      if (row.embedding.byteLength !== dim * 4) continue;
      bytesView.set(row.embedding, ids.length * dim * 4);
      ids.push(Number(row.id));
    }
    return { dim, ids, data, skipped: list.length - ids.length };
  }

  /** 컬렉션에서 지정한 모델이 아닌(또는 모델을 모르는) 벡터를 가진 청크 수 – 재색인이 끝났는지 판단 */
  countChunksWithOtherEmbedding(collectionId: string, embeddingModel: string): number {
    const row = this.db
      .prepare(
        `SELECT count(*) AS n FROM chunks
         WHERE collection_id = ? AND embedding IS NOT NULL AND (embedding_model IS NULL OR embedding_model <> ?)`,
      )
      .get(collectionId, embeddingModel) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }
}
