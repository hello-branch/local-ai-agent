/**
 * DocumentService – 문서 컬렉션 관리와 수집 파이프라인 (설계서 §7.1)
 * =============================================================================
 * 수집 파이프라인 (문서 1건)
 *   업로드 → 원본 보관 → [대기열] → 파싱 → OCR(필요한 페이지만) → 페이지 저장
 *        → 청킹 → 임베딩 → 청크·색인 저장(트랜잭션) → ready
 *
 * - 작업은 백그라운드 대기열에서 rag.ingestConcurrency개씩(기본 1) 처리한다. 채팅 추론이 우선이다.
 * - 같은 컬렉션에 같은 파일(SHA-256 동일)을 다시 올리면 중복으로 거부한다.
 * - OCR 검토에서 페이지 텍스트를 고치면 OCR을 다시 하지 않고 "청킹부터" 다시 색인한다(rechunk).
 * - 서버가 처리 도중 꺼졌다면 다음 시작 때 미완료 문서를 다시 대기열에 넣는다(resumeUnfinished).
 * - 임베딩에 실패해도 키워드 검색은 되도록 ready로 두고 경고를 남긴다.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { AuthUser } from "@/shared/schemas/auth";
import {
  SUPPORTED_DOCUMENT_EXTENSIONS,
  type CollectionInfo,
  type CollectionSharingInput,
  type CreateCollectionInput,
  type DocumentInfo,
  type PageInfo,
} from "@/shared/schemas/document";
import { chunkPages, embeddingInput } from "../documents/chunker";
import { canReadCollection, canWriteCollection } from "../documents/collection-access";
import { renderSourceImage } from "../documents/ocr/page-image";
import { parseDocument } from "../documents/parsers";
import type { OcrSource } from "../documents/parsers/types";
import { zipLimitsForUpload } from "../documents/parsers/zip-guard";
import { AppError, errorMessage } from "../errors";
import type {
  ChunkRecord,
  DocumentRepository,
  NewChunk,
  NewPage,
  StoredDocument,
} from "../repositories/document-repository";
import type { ConfigService } from "./config-service";
import type { EmbeddingService } from "./embedding-service";
import type { OcrService } from "./ocr-service";
import type { SearchService } from "./search-service";

/** 대기열 작업: full = 파싱부터 전부 / rechunk = 저장된 페이지로 청킹·임베딩만 */
interface IngestJob {
  documentId: string;
  kind: "full" | "rechunk";
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp"]);

/** SQLite UNIQUE 제약 위반인지 (node:sqlite는 메시지에 "UNIQUE constraint failed"를 담는다) */
function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

/** 파일 이름에서 경로 구분자·제어 문자 제거 (원본 보관 시 안전한 이름) */
function sanitizeFileName(name: string): string {
  const base = path.basename(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim();
  return base.length > 0 ? base.slice(0, 200) : "document";
}

/** 파일 SHA-256 (메모리에 전부 올리지 않고 흘려 읽으며 계산) */
async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * 파일 이동: 같은 볼륨이면 rename(즉시), 다른 볼륨(EXDEV)이면 복사 후 원본 삭제
 * 설정에서 문서 폴더를 다른 드라이브로 옮긴 경우에도 업로드가 실패하지 않게 한다.
 */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await fs.copyFile(from, to);
    await fs.rm(from, { force: true });
  }
}

export class DocumentService {
  private readonly queue: IngestJob[] = [];
  private running = 0;
  /** 지금 처리 중인 문서 ID (같은 문서를 동시에 두 번 처리하지 않도록) */
  private readonly runningDocuments = new Set<string>();
  /** 처리 중인 문서의 작업 종류 (OCR 검토 저장 시 full 재파싱과 겹치는지 판단) */
  private readonly runningKinds = new Map<string, IngestJob["kind"]>();
  /** 처리 중인 문서의 중단 컨트롤러 (삭제 시 중단) */
  private readonly controllers = new Map<string, AbortController>();

  constructor(
    private readonly configService: ConfigService,
    private readonly repository: DocumentRepository,
    private readonly ocrService: OcrService,
    private readonly embeddingService: EmbeddingService,
    private readonly searchService: SearchService,
  ) {}

  // ---------------------------------------------------------------------------
  // [Phase 3] 접근 권한
  //   읽기: 관리자 / 소유자 / 공유 컬렉션(모두 공개 또는 권한 부여된 사용자)
  //   쓰기(문서 업로드·삭제·재처리·OCR 검토 저장·컬렉션 삭제): 관리자 / 소유자
  // ---------------------------------------------------------------------------

  /** 사용자가 읽을 수 있는 컬렉션인지 */
  canRead(user: AuthUser, collection: CollectionInfo): boolean {
    return canReadCollection(user, collection);
  }

  /** 사용자가 문서를 올리고 지울 수 있는 컬렉션인지 */
  canWrite(user: AuthUser, collection: CollectionInfo): boolean {
    return canWriteCollection(user, collection);
  }

  /** 컬렉션 조회 + 권한 확인 (권한이 없으면 존재 여부도 숨기기 위해 NOT_FOUND) */
  private requireCollection(user: AuthUser, id: string, access: "read" | "write"): CollectionInfo {
    const collection = this.repository.getCollection(id);
    if (!collection || !this.canRead(user, collection)) throw new AppError("NOT_FOUND", "컬렉션을 찾을 수 없습니다.");
    if (access === "write" && !this.canWrite(user, collection)) {
      throw new AppError("POLICY_VIOLATION", "이 컬렉션의 문서를 바꿀 권한이 없습니다(소유자·관리자만 가능).");
    }
    return collection;
  }

  /** 문서 조회 + 소속 컬렉션 권한 확인 */
  private requireDocument(user: AuthUser, id: string, access: "read" | "write"): StoredDocument {
    const doc = this.repository.getDocument(id);
    if (!doc) throw new AppError("NOT_FOUND", "문서를 찾을 수 없습니다.");
    this.requireCollection(user, doc.collectionId, access);
    return doc;
  }

  // ---------------------------------------------------------------------------
  // 컬렉션
  // ---------------------------------------------------------------------------

  /** 사용자가 읽을 수 있는 컬렉션 목록 (쓰기 가능 여부 포함) */
  listCollections(user: AuthUser): CollectionInfo[] {
    return this.repository
      .listCollections()
      .filter((c) => this.canRead(user, c))
      .map((c) => ({ ...c, canWrite: this.canWrite(user, c) }));
  }

  createCollection(user: AuthUser, input: CreateCollectionInput): CollectionInfo {
    if (input.shared && user.role !== "admin") {
      throw new AppError("POLICY_VIOLATION", "공유 컬렉션은 관리자만 만들 수 있습니다.");
    }
    if (this.repository.findCollectionByName(input.name)) {
      throw new AppError("CONFLICT", `같은 이름의 컬렉션이 이미 있습니다: ${input.name}`);
    }
    const id = randomUUID();
    this.repository.createCollection({
      id,
      name: input.name,
      description: input.description,
      ownerId: input.shared ? null : user.id,
    });
    return this.listCollections(user).find((c) => c.id === id)!;
  }

  /** 공유 컬렉션 읽기 권한 변경 (관리자 전용) */
  setSharing(user: AuthUser, id: string, input: CollectionSharingInput): CollectionInfo {
    if (user.role !== "admin") throw new AppError("POLICY_VIOLATION", "관리자만 공유 설정을 바꿀 수 있습니다.");
    const collection = this.requireCollection(user, id, "write");
    if (collection.ownerId !== null) throw new AppError("CONFLICT", "개인 컬렉션은 공유 설정이 없습니다.");
    this.repository.setCollectionSharing(id, input.sharedWithAll, input.grantedUserIds);
    return this.listCollections(user).find((c) => c.id === id)!;
  }

  async deleteCollection(user: AuthUser, id: string): Promise<void> {
    this.requireCollection(user, id, "write");
    await this.removeCollection(id);
  }

  /** 컬렉션과 문서·원본 파일 삭제 (권한 확인 없이 – 내부용) */
  private async removeCollection(id: string): Promise<void> {
    const documents = this.repository.listDocuments(id);
    for (const doc of documents) this.controllers.get(doc.id)?.abort("deleted");
    // DB 삭제(문서·페이지·청크 CASCADE) 후 원본 파일 삭제
    this.repository.deleteCollection(id);
    await Promise.all(documents.map((doc) => this.removeStoredFiles(doc)));
    this.searchService.invalidate(id);
  }

  /** 사용자 삭제 시: 그 사용자의 개인 컬렉션 모두 삭제 */
  async deleteCollectionsOwnedBy(userId: string): Promise<void> {
    for (const collection of this.repository.listCollections().filter((c) => c.ownerId === userId)) {
      await this.removeCollection(collection.id);
    }
  }

  /**
   * 컬렉션 전체 재색인 (임베딩 모델을 바꾼 뒤 사용)
   * 문서 1건 재처리(reindexDocument)와 같은 규칙을 문서마다 적용한다.
   *   - 페이지가 없는 문서(파싱 실패 등)는 파싱부터 다시(full), 나머지는 청킹·임베딩만(rechunk)
   *   - 상태를 pending으로 바꿔 화면이 진행 상황을 갱신(폴링)하게 한다.
   *   - 지금 처리 중인 문서는 건너뛴다. (처리가 끝나면 현재 설정의 모델로 이미 색인되어 있다)
   * @returns 대기열에 넣은 문서 수와 건너뛴(처리 중) 문서 수
   */
  reindexCollection(user: AuthUser, id: string): { queued: number; skipped: number } {
    this.requireCollection(user, id, "write");
    let queued = 0;
    let skipped = 0;
    for (const doc of this.repository.listDocuments(id)) {
      if (doc.status === "processing") {
        skipped += 1;
        continue;
      }
      this.scheduleReindex(doc, false);
      queued += 1;
    }
    return { queued, skipped };
  }

  // ---------------------------------------------------------------------------
  // 문서
  // ---------------------------------------------------------------------------

  /** 문서 목록: 컬렉션을 지정하면 그 컬렉션, 아니면 읽을 수 있는 모든 컬렉션 */
  listDocuments(user: AuthUser, collectionId?: string): DocumentInfo[] {
    if (collectionId) this.requireCollection(user, collectionId, "read");
    const readable = new Set(this.listCollections(user).map((c) => c.id));
    return this.repository
      .listDocuments(collectionId)
      .filter((doc) => readable.has(doc.collectionId))
      .map(({ storedPath: _ignored, ...doc }) => doc);
  }

  getDocument(user: AuthUser, id: string): DocumentInfo {
    const { storedPath: _ignored, ...doc } = this.requireDocument(user, id, "read");
    return doc;
  }

  /** 원본 파일 절대 경로 */
  private absolutePath(doc: StoredDocument): string {
    return path.join(this.configService.getPaths().documentsDir, doc.storedPath);
  }

  /**
   * 업로드 공통 검사: 권한·형식·크기
   * @returns 보관용으로 정리한 파일 이름과 확장자
   */
  private validateUpload(user: AuthUser, collectionId: string, originalName: string, sizeBytes: number): { fileName: string; extension: string } {
    const { rag } = this.configService.get();
    this.requireCollection(user, collectionId, "write");

    const fileName = sanitizeFileName(originalName);
    const extension = path.extname(fileName).toLowerCase();
    if (extension === ".hwp") {
      throw new AppError("VALIDATION_ERROR", "HWP 파일은 지원하지 않습니다. 한글에서 '다른 이름으로 저장 → HWPX'로 변환해 올려 주세요.");
    }
    if (!(SUPPORTED_DOCUMENT_EXTENSIONS as readonly string[]).includes(extension)) {
      throw new AppError("VALIDATION_ERROR", `지원하지 않는 형식입니다(${extension || "확장자 없음"}).`);
    }
    if (sizeBytes === 0) throw new AppError("VALIDATION_ERROR", "빈 파일입니다.");
    if (sizeBytes > rag.maxUploadMb * 1024 * 1024) {
      throw new AppError("VALIDATION_ERROR", `파일이 너무 큽니다(최대 ${rag.maxUploadMb}MB).`);
    }
    return { fileName, extension };
  }

  /**
   * 업로드: 권한·형식·크기·중복 검사 → 원본 보관 → DB 기록 → 대기열 등록
   * (메모리의 바이트 배열 – 테스트·내부 호출용. HTTP 업로드는 uploadFromFile을 쓴다)
   */
  async upload(user: AuthUser, collectionId: string, originalName: string, bytes: Buffer): Promise<DocumentInfo> {
    const { fileName, extension } = this.validateUpload(user, collectionId, originalName, bytes.length);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return this.storeAndRegister(user, { collectionId, fileName, extension, sizeBytes: bytes.length, sha256 }, (absolute) =>
      fs.writeFile(absolute, bytes),
    );
  }

  /**
   * 업로드 (디스크의 임시 파일) – 스트리밍 업로드용
   * 큰 파일을 메모리에 올리지 않도록 해시는 파일을 흘려 읽으며 계산하고, 보관 폴더로는 rename으로 옮긴다.
   * 임시 파일은 같은 볼륨(데이터 폴더 아래)에 있으므로 보통 복사 없이 즉시 옮겨진다.
   * 성공하면 tempPath는 더 이상 존재하지 않는다. 실패하면 tempPath는 그대로 남으므로 호출자가 지운다.
   */
  async uploadFromFile(user: AuthUser, collectionId: string, originalName: string, tempPath: string): Promise<DocumentInfo> {
    const { size } = await fs.stat(tempPath);
    const { fileName, extension } = this.validateUpload(user, collectionId, originalName, size);
    const sha256 = await sha256OfFile(tempPath);
    return this.storeAndRegister(user, { collectionId, fileName, extension, sizeBytes: size, sha256 }, (absolute) =>
      moveFile(tempPath, absolute),
    );
  }

  /**
   * 중복 검사 → 원본 보관(write 콜백) → DB 기록 → 대기열 등록 (upload·uploadFromFile 공통)
   */
  private async storeAndRegister(
    user: AuthUser,
    file: { collectionId: string; fileName: string; extension: string; sizeBytes: number; sha256: string },
    write: (absolute: string) => Promise<void>,
  ): Promise<DocumentInfo> {
    const { collectionId, fileName, extension, sizeBytes, sha256 } = file;
    const duplicate = this.repository.findDocumentBySha(collectionId, sha256);
    if (duplicate) throw new AppError("CONFLICT", `이미 등록된 파일입니다: ${duplicate.fileName}`);

    const id = randomUUID();
    const storedPath = path.join(id, fileName);
    const absolute = path.join(this.configService.getPaths().documentsDir, storedPath);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    try {
      await write(absolute);
    } catch (error) {
      // 보관 실패 시 만들다 만 폴더를 남기지 않는다.
      await fs.rm(path.dirname(absolute), { recursive: true, force: true });
      throw error;
    }

    try {
      this.repository.createDocument({ id, collectionId, fileName, extension, sizeBytes, sha256, storedPath });
    } catch (error) {
      // DB 기록 실패 시 보관한 파일도 지워 일관성 유지
      await fs.rm(path.dirname(absolute), { recursive: true, force: true });
      // 위의 중복 검사와 INSERT 사이(파일 저장 await 중)에 같은 파일이 동시에 올라온 경우:
      // UNIQUE(collection_id, sha256) 위반을 중복 검사와 같은 CONFLICT 응답으로 바꾼다.
      if (isUniqueViolation(error)) {
        const existing = this.repository.findDocumentBySha(collectionId, sha256);
        throw new AppError("CONFLICT", `이미 등록된 파일입니다: ${existing?.fileName ?? fileName}`);
      }
      throw error;
    }
    this.enqueue({ documentId: id, kind: "full" });
    return this.getDocument(user, id);
  }

  async deleteDocument(user: AuthUser, id: string): Promise<void> {
    const doc = this.requireDocument(user, id, "write");
    this.controllers.get(id)?.abort("deleted");
    this.repository.deleteDocument(id);
    await this.removeStoredFiles(doc);
    this.searchService.invalidate(doc.collectionId);
  }

  /** 재처리: reparse=true면 파싱·OCR부터, false면 저장된 페이지로 청킹·임베딩만 */
  reindexDocument(user: AuthUser, id: string, reparse: boolean): void {
    const doc = this.requireDocument(user, id, "write");
    if (doc.status === "processing") throw new AppError("CONFLICT", "처리 중인 문서입니다. 끝난 뒤 다시 시도하세요.");
    this.scheduleReindex(doc, reparse);
  }

  /** 재처리 등록 공통 규칙: 페이지가 없으면(파싱 실패 등) 파싱부터, 상태는 pending */
  private scheduleReindex(doc: StoredDocument, reparse: boolean): void {
    this.repository.updateStatus(doc.id, "pending", "다시 처리 대기 중");
    this.enqueue({ documentId: doc.id, kind: reparse || doc.pageCount === 0 ? "full" : "rechunk" });
  }

  getPages(user: AuthUser, id: string, reviewOnly: boolean): PageInfo[] {
    this.requireDocument(user, id, "read");
    return this.repository.getPages(id, reviewOnly);
  }

  /**
   * OCR 검토: 페이지 텍스트 수정 → 검토 완료 처리 → 청킹부터 재색인
   * - 파싱부터 다시 하는 작업(full)이 실행 중이거나 대기 중이면 거부한다(페이지를 새 파싱 결과로 덮어쓰므로).
   * - 재색인(rechunk)만 실행 중이면 저장하고 재색인을 한 번 더 등록한다.
   *   실행 중인 재색인은 시작할 때 읽은 페이지로 청크를 만들므로 이번 수정이 빠질 수 있지만,
   *   대기열 작업은 그 처리가 끝난 뒤 DB의 페이지를 다시 읽어 색인한다(같은 문서 대기 작업은 1건으로 합쳐짐).
   *   재색인은 페이지를 쓰지 않으므로 사람이 고친 텍스트가 덮어써지지 않는다.
   */
  updatePage(user: AuthUser, id: string, pageNo: number, text: string): void {
    this.requireDocument(user, id, "write");
    const reparsing =
      this.runningKinds.get(id) === "full" || this.queue.some((j) => j.documentId === id && j.kind === "full");
    if (reparsing) throw new AppError("CONFLICT", "파싱부터 다시 처리 중인 문서는 수정할 수 없습니다. 끝난 뒤 다시 시도하세요.");
    if (!this.repository.updatePageText(id, pageNo, text)) throw new AppError("NOT_FOUND", `페이지가 없습니다: ${pageNo}`);
    // 재색인이 실행 중이면 상태(processing)는 그대로 두고, 끝날 때 대기 작업이 있으면 pending으로 바뀐다(process).
    if (!this.runningDocuments.has(id)) this.repository.updateStatus(id, "pending", "수정 내용 반영 대기 중");
    this.enqueue({ documentId: id, kind: "rechunk" });
  }

  /** 검토 화면용 페이지 원본 이미지 (PDF·이미지 문서만) */
  async renderPageImage(user: AuthUser, id: string, pageNo: number): Promise<Buffer> {
    const doc = this.requireDocument(user, id, "read");
    const filePath = this.absolutePath(doc);
    let source: OcrSource;
    if (doc.extension === ".pdf") source = { kind: "pdf-page", filePath, pageNo };
    else if (IMAGE_EXTENSIONS.has(doc.extension)) source = { kind: "image", filePath, frame: pageNo - 1 };
    else throw new AppError("VALIDATION_ERROR", "PDF·이미지 문서만 페이지 이미지를 볼 수 있습니다.");
    try {
      // 화면 표시용이므로 OCR보다 낮은 해상도로 렌더링
      return await renderSourceImage(source, 110);
    } catch (error) {
      throw new AppError("NOT_FOUND", `페이지 이미지를 만들 수 없습니다: ${errorMessage(error)}`);
    }
  }

  // ---------------------------------------------------------------------------
  // [Phase 4] VLM 보정 (OcrCorrectionService 전용 – 사용자 권한 검사 없음)
  // ---------------------------------------------------------------------------

  /** 페이지 이미지 원본 위치 (PDF·이미지 문서만, 아니면 null) */
  ocrSourceFor(documentId: string, pageNo: number): OcrSource | null {
    const doc = this.repository.getDocument(documentId);
    if (!doc) return null;
    const filePath = this.absolutePath(doc);
    if (doc.extension === ".pdf") return { kind: "pdf-page", filePath, pageNo };
    if (IMAGE_EXTENSIONS.has(doc.extension)) return { kind: "image", filePath, frame: pageNo - 1 };
    return null;
  }

  /**
   * VLM 보정 결과 저장. 자동 채택이면 청킹부터 다시 색인한다.
   * 보정하는 동안 사람이 페이지를 고쳤거나(manual) 문서를 다시 처리해 OCR 텍스트가 바뀌었으면
   * 결과를 버린다(사람의 수정을 덮어쓰지 않음). 이때는 재색인도 하지 않는다.
   * @param expectedText VLM에 보낼 때의 OCR 텍스트 (주면 지금 텍스트와 같을 때만 반영)
   * @returns 반영했으면 true, 건너뛰었으면 false
   */
  applyVlmResult(
    documentId: string,
    pageNo: number,
    result: { status: "done" | "accepted" | "failed"; text: string | null; similarity: number | null },
    expectedText?: string,
  ): boolean {
    const doc = this.repository.getDocument(documentId);
    if (!doc) return false;
    const applied = this.repository.setVlmResult(documentId, pageNo, result, expectedText);
    if (applied && result.status === "accepted") {
      this.repository.updateStatus(documentId, "pending", "VLM 보정 결과 반영 대기 중");
      this.enqueue({ documentId, kind: "rechunk" });
    }
    return applied;
  }

  /** [Tool용] 청크 조회 (get_document_section) */
  getChunksForTools(ids: number[]): ChunkRecord[] {
    return this.repository.getChunks(ids);
  }

  /** [Tool용] 같은 문서의 앞뒤 청크 */
  getNeighborChunksForTools(documentId: string, chunkIndex: number, radius: number): ChunkRecord[] {
    return this.repository.getNeighborChunks(documentId, chunkIndex, radius);
  }

  /** 서버 시작 시: 처리 도중 멈춘 문서를 다시 대기열에 넣는다. */
  resumeUnfinished(): number {
    const unfinished = this.repository.listUnfinishedDocuments();
    for (const doc of unfinished) this.enqueue({ documentId: doc.id, kind: doc.pageCount > 0 ? "rechunk" : "full" });
    return unfinished.length;
  }

  /** 대기열이 빌 때까지 기다린다. (테스트용) */
  async waitForIdle(timeoutMs = 30_000): Promise<void> {
    const started = Date.now();
    while (this.queue.length > 0 || this.running > 0) {
      if (Date.now() - started > timeoutMs) throw new Error("문서 처리 대기 시간 초과");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  // ---------------------------------------------------------------------------
  // 대기열·처리
  // ---------------------------------------------------------------------------

  /**
   * 대기열에 작업 추가
   * - 같은 문서의 대기 작업이 있으면 더 큰 작업(full)으로 합친다.
   * - 같은 문서가 지금 처리 중이면 대기열에 남겨 두고, 처리가 끝난 뒤에 시작한다(pump가 건너뜀).
   *   처리 중 바뀐 내용(페이지 수정·VLM 반영)을 놓치지 않으면서, 한 문서를 동시에 두 번 처리하지 않는다.
   */
  private enqueue(job: IngestJob): void {
    const existing = this.queue.find((j) => j.documentId === job.documentId);
    if (existing) {
      if (job.kind === "full") existing.kind = "full";
    } else {
      this.queue.push({ ...job });
    }
    this.pump();
  }

  /** 동시 작업 수 안에서 대기열 처리 (처리 중인 문서의 작업은 끝날 때까지 미룬다) */
  private pump(): void {
    const { ingestConcurrency } = this.configService.get().rag;
    while (this.running < ingestConcurrency) {
      const index = this.queue.findIndex((j) => !this.runningDocuments.has(j.documentId));
      if (index < 0) break;
      const [job] = this.queue.splice(index, 1);
      if (!job) break;
      this.running += 1;
      this.runningDocuments.add(job.documentId);
      this.runningKinds.set(job.documentId, job.kind);
      void this.process(job).finally(() => {
        this.running -= 1;
        this.runningDocuments.delete(job.documentId);
        this.runningKinds.delete(job.documentId);
        this.pump();
      });
    }
  }

  private async process(job: IngestJob): Promise<void> {
    const doc = this.repository.getDocument(job.documentId);
    if (!doc) return; // 대기 중 삭제됨
    const controller = new AbortController();
    this.controllers.set(doc.id, controller);
    const signal = controller.signal;

    try {
      this.repository.updateStatus(doc.id, "processing", job.kind === "full" ? "파싱 중" : "청킹 중");
      const ocrWarning = job.kind === "full" ? await this.parseAndOcr(doc, signal) : null;
      const indexWarning = await this.chunkAndIndex(doc, signal);
      const warning = [ocrWarning, indexWarning].filter(Boolean).join(" / ") || null;
      if (!this.repository.getDocument(doc.id)) return; // 처리 중 삭제됨
      // 처리 중에 들어온 수정(OCR 검토 저장 등)의 재색인이 대기 중이면 아직 ready가 아니다.
      if (this.queue.some((j) => j.documentId === doc.id)) this.repository.updateStatus(doc.id, "pending", "수정 내용 반영 대기 중");
      else this.repository.updateStatus(doc.id, "ready", null, warning);
    } catch (error) {
      if (signal.aborted || !this.repository.getDocument(doc.id)) return;
      console.error(`[documents] 처리 실패(${doc.fileName}):`, error);
      this.repository.updateStatus(doc.id, "error", null, errorMessage(error));
    } finally {
      this.controllers.delete(doc.id);
      this.searchService.invalidate(doc.collectionId);
    }
  }

  /** 파싱 + OCR → 페이지 저장. OCR을 못 한 페이지가 있으면 그 이유를 돌려준다. */
  private async parseAndOcr(doc: StoredDocument, signal: AbortSignal): Promise<string | null> {
    const { ocr, rag } = this.configService.get();
    const parsed = await parseDocument(this.absolutePath(doc), {
      minTextChars: ocr.minTextChars,
      signal,
      zipLimits: zipLimitsForUpload(rag.maxUploadMb),
    });

    const jobs = parsed.pages
      .filter((p) => p.ocrSource !== null)
      .map((p) => ({ pageNo: p.pageNo, source: p.ocrSource! }));
    if (jobs.length > 0) this.repository.updateProgress(doc.id, `OCR 0/${jobs.length}쪽`);
    const ocrResults = new Map(
      (
        await this.ocrService.recognizePages(jobs, signal, (done, total) =>
          this.repository.updateProgress(doc.id, `OCR ${done}/${total}쪽`),
        )
      ).map((r) => [r.pageNo, r]),
    );

    const pages: NewPage[] = parsed.pages.map((page) => {
      const result = ocrResults.get(page.pageNo);
      if (!result) {
        return { pageNo: page.pageNo, text: page.text, source: page.text.trim() ? "text" : "empty", ocrConfidence: null, needsReview: false };
      }
      // OCR 결과가 없으면 텍스트 레이어의 얼마 안 되는 글자라도 남긴다.
      const text = result.text.trim() ? result.text : page.text;
      return {
        pageNo: page.pageNo,
        text,
        // OCR을 못 했으면 텍스트 레이어 글자가 남아 있는지에 따라 text / empty
        source: result.confidence !== null ? "ocr" : text.trim() ? "text" : "empty",
        ocrConfidence: result.confidence,
        needsReview: result.needsReview,
        skewDeg: result.skewDeg,
      };
    });
    this.repository.replacePages(doc.id, pages);

    // OCR 실패 사유(엔진 미반입, 시간 초과 등)를 중복 없이 모아 안내한다.
    const reasons = [...new Set([...ocrResults.values()].map((r) => r.error).filter((e): e is string => e !== null))];
    return reasons.length > 0 ? `OCR 실패: ${reasons.join("; ")}` : null;
  }

  /** 페이지 → 청크 → 임베딩 → 저장. 경고 문구(없으면 null)를 돌려준다. */
  private async chunkAndIndex(doc: StoredDocument, signal: AbortSignal): Promise<string | null> {
    const { rag } = this.configService.get();
    const pages = this.repository.getPages(doc.id);
    const drafts = chunkPages(
      pages
        .filter((p) => p.text.trim().length > 0)
        .map((p) => ({ pageNo: p.pageNo, text: p.text, ocr: p.source === "ocr" || p.source === "vlm", ocrConfidence: p.ocrConfidence })),
      { chunkTokens: rag.chunkTokens, overlapRatio: rag.chunkOverlapRatio },
    );

    let embeddings: (Float32Array | null)[] = drafts.map(() => null);
    // 벡터를 만든 모델 (임베딩을 시작할 때의 설정 기준. 처리 중 설정이 바뀌어도 실제 사용한 모델을 남긴다)
    let embeddingModel: string | null = null;
    let warning: string | null = null;
    const reviewCount = pages.filter((p) => p.needsReview).length;
    if (reviewCount > 0) warning = `OCR 검토가 필요한 페이지 ${reviewCount}개`;

    if (drafts.length > 0 && this.embeddingService.isEnabled()) {
      try {
        this.repository.updateProgress(doc.id, `임베딩 0/${drafts.length}`);
        embeddingModel = this.embeddingService.modelId;
        const vectors = await this.embeddingService.embed(
          drafts.map((d) => embeddingInput(doc.fileName, d)),
          "document",
          signal,
        );
        embeddings = vectors;
      } catch (error) {
        if (signal.aborted) throw error;
        const message = `임베딩 실패로 키워드 검색만 가능합니다: ${errorMessage(error)}`;
        warning = warning ? `${warning} / ${message}` : message;
      }
    }

    const chunks: NewChunk[] = drafts.map((draft, i) => ({ ...draft, embedding: embeddings[i] ?? null }));
    if (!this.repository.getDocument(doc.id)) return null;
    const dims = chunks.find((c) => c.embedding !== null)?.embedding?.length ?? null;
    this.repository.replaceChunks(doc.id, doc.collectionId, chunks, dims !== null ? embeddingModel : null);
    if (dims !== null && embeddingModel) this.updateCollectionEmbedding(doc.collectionId, embeddingModel, dims);
    if (drafts.length === 0) {
      const empty = "추출된 텍스트가 없습니다(스캔 문서라면 OCR 설정을 확인하세요).";
      warning = warning ? `${warning} / ${empty}` : empty;
    }
    return warning;
  }

  /**
   * 컬렉션의 임베딩 모델 기록 (청크를 저장한 뒤 호출)
   * - 처음 색인이면 바로 기록한다.
   * - 모델이 바뀐 경우, 다른 모델로 만든 벡터가 컬렉션에 하나도 남지 않았을 때만 기록을 바꾼다.
   *   (문서 1건만 새 모델로 색인한 상태에서 기록을 바꾸면 화면의 재색인 안내가 사라지는데,
   *    나머지 청크는 여전히 옛 모델 벡터라 의미 검색에서 빠져 있기 때문)
   */
  private updateCollectionEmbedding(collectionId: string, modelId: string, dims: number): void {
    const collection = this.repository.getCollection(collectionId);
    if (!collection || collection.embeddingModelId === modelId) return;
    if (collection.embeddingModelId && this.repository.countChunksWithOtherEmbedding(collectionId, modelId) > 0) return;
    this.repository.setCollectionEmbedding(collectionId, modelId, dims);
  }

  private async removeStoredFiles(doc: StoredDocument): Promise<void> {
    const dir = path.dirname(this.absolutePath(doc));
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
