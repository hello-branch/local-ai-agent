/**
 * 문서 기능 코드 리뷰 수정 사항 테스트
 * =============================================================================
 * ① VLM 보정 결과가 사람이 고친 페이지를 덮어쓰지 않음
 * ② 스키마 v4(청크별 임베딩 모델) 마이그레이션 + 벡터 검색의 모델 필터 + 컬렉션 모델 기록 시점
 * ③ 컬렉션 재색인이 문서 재처리와 같은 규칙(페이지 없으면 full, 상태 pending)을 따름
 * ④ ZIP 압축 해제 한도 (압축 폭탄 방어)
 * ⑤ PDF를 OCR 한 번 동안 한 번만 열기
 * ⑥ 같은 문서를 동시에 두 번 처리하지 않음 / 동시 업로드 UNIQUE 경합 → CONFLICT
 * ⑦ 1글자 검색어 대체 규칙
 */
import fs from "node:fs";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { collectionNeedsReindex } from "@/shared/schemas/document";
import { AppDatabase } from "@/server/db/database";
import { PdfRenderCache } from "@/server/documents/parsers/pdf-parser";
import { parsePptx } from "@/server/documents/parsers/pptx-parser";
import {
  assertZipWithinLimits,
  readZipTextEntries,
  ZipTooLargeError,
  zipLimitsForUpload,
} from "@/server/documents/parsers/zip-guard";
import { AppError } from "@/server/errors";
import type { LlmProvider } from "@/server/providers/llm-provider";
import { DocumentRepository } from "@/server/repositories/document-repository";
import { OcrCorrectionService } from "@/server/services/ocr-correction-service";
import { extractTerms } from "@/server/services/search-service";
import { createTestServices, FakeOcrEngine, tempDir } from "./helpers";

const blankPng = () => sharp({ create: { width: 200, height: 100, channels: 3, background: "#ffffff" } }).png().toBuffer();
const MB = 1024 * 1024;

// =============================================================================
// ① VLM 결과 vs 사람의 수정
// =============================================================================

describe("VLM 보정 결과 반영 조건", () => {
  async function setup() {
    const services = createTestServices({
      ocr: new FakeOcrEngine({ text: "연차휴가는 15일이다 흐릿", confidence: 40 }),
      config: { ocr: { vlm: { enabled: true, minIdleSec: 0 } } },
    });
    const { admin, documentService } = services;
    const { id } = documentService.createCollection(admin, { name: "스캔", description: "", shared: false });
    const doc = await documentService.upload(admin, id, "scan.png", await blankPng());
    await documentService.waitForIdle();
    return { ...services, doc };
  }

  it("VLM이 읽는 동안 사람이 고친 페이지(manual)에는 결과를 반영하지 않는다", async () => {
    const { admin, doc, documentService, documentRepository, configService, queue } = await setup();
    // VLM 호출 도중 사람이 검토 화면에서 페이지를 저장한 상황
    const provider: LlmProvider = {
      chat: async () => ({ content: "", toolCalls: [], finishReason: "stop", usage: { promptTokens: 0, completionTokens: 0, estimated: true }, tokensPerSec: null }),
      forwardChatCompletion: async () => {
        documentService.updatePage(admin, doc.id, 1, "사람이 고친 본문");
        // OCR 결과와 거의 같아 원래라면 자동 채택(accepted)될 응답
        return Response.json({ choices: [{ message: { content: "연차휴가는 15일이다" } }] });
      },
      health: async () => true,
    };
    const correction = new OcrCorrectionService(configService, { supportsVision: () => true }, provider, queue, documentRepository, documentService);
    expect(await correction.runOnce(true)).toBe(1);
    await documentService.waitForIdle();

    const [page] = documentRepository.getPages(doc.id);
    expect(page!.source).toBe("manual");
    expect(page!.text).toBe("사람이 고친 본문");
    expect(page!.vlmStatus).toBeNull();
    expect(documentService.getDocument(admin, doc.id).status).toBe("ready");
  });

  it("OCR 텍스트가 바뀌었거나 이미 처리한 페이지면 false를 돌려주고 재색인하지 않는다", async () => {
    const { admin, doc, documentService, documentRepository } = await setup();
    const result = { status: "accepted" as const, text: "VLM 본문", similarity: 0.9 };
    // VLM에 보낸 텍스트와 지금 텍스트가 다름 → 건너뜀
    expect(documentService.applyVlmResult(doc.id, 1, result, "다른 OCR 텍스트")).toBe(false);
    expect(documentService.getDocument(admin, doc.id).status).toBe("ready");
    // 같으면 반영 → 재색인 대기
    expect(documentService.applyVlmResult(doc.id, 1, result, "연차휴가는 15일이다 흐릿")).toBe(true);
    expect(["pending", "processing"]).toContain(documentService.getDocument(admin, doc.id).status);
    await documentService.waitForIdle();
    // 이미 VLM으로 바뀐 페이지에 다시 오면 건너뜀
    expect(documentRepository.setVlmResult(doc.id, 1, { status: "failed", text: null, similarity: null })).toBe(false);
    expect(documentRepository.getPages(doc.id)[0]!.vlmStatus).toBe("accepted");
  });
});

// =============================================================================
// ② 청크별 임베딩 모델
// =============================================================================

describe("청크별 임베딩 모델 (스키마 v4)", () => {
  it("v3 DB를 올리면 백업 후 기존 벡터에 컬렉션의 모델을 채운다", () => {
    const dir = tempDir();
    const file = path.join(dir, "app.db");
    const first = new AppDatabase(file);
    const repo = new DocumentRepository(first);
    repo.createCollection({ id: "c1", name: "c1", description: "", ownerId: null });
    repo.createDocument({ id: "d1", collectionId: "c1", fileName: "a.txt", extension: ".txt", sizeBytes: 1, sha256: "x", storedPath: "d1/a.txt" });
    const chunk = { chunkIndex: 0, pageFrom: 1, pageTo: 1, heading: "", text: "본문", ocr: false, ocrConfidence: null };
    repo.replaceChunks("d1", "c1", [
      { ...chunk, embedding: new Float32Array([1, 0]) },
      { ...chunk, chunkIndex: 1, embedding: null },
    ]);
    repo.setCollectionEmbedding("c1", "old-model", 2);
    // v3 상태로 되돌린다(v4에서 추가한 열·색인 제거)
    first.db.exec("DROP INDEX idx_chunks_collection_model; ALTER TABLE chunks DROP COLUMN embedding_model; PRAGMA user_version = 3");
    first.close();

    const upgraded = new AppDatabase(file);
    expect(upgraded.schemaVersion).toBe(AppDatabase.latestSchemaVersion);
    expect(AppDatabase.latestSchemaVersion).toBeGreaterThanOrEqual(4);
    const rows = upgraded.db.prepare("SELECT chunk_index, embedding_model FROM chunks ORDER BY chunk_index").all() as unknown as {
      chunk_index: number;
      embedding_model: string | null;
    }[];
    expect(rows.map((r) => r.embedding_model)).toEqual(["old-model", null]);
    expect(fs.readdirSync(path.join(dir, "backups")).some((name) => /^app-v3-.*\.db$/.test(name))).toBe(true);
    const upgradedRepo = new DocumentRepository(upgraded);
    expect(upgradedRepo.loadEmbeddings(["c1"], "old-model")).toHaveLength(1);
    expect(upgradedRepo.loadEmbeddings(["c1"], "new-model")).toHaveLength(0);
    upgraded.close();
  });

  it("의미 검색은 현재 모델로 만든 벡터만 쓰고, 컬렉션 모델 기록은 모든 청크가 바뀐 뒤에 바뀐다", async () => {
    const { admin, documentService, documentRepository, database, searchService } = createTestServices();
    const { id } = documentService.createCollection(admin, { name: "규정", description: "", shared: false });
    const a = await documentService.upload(admin, id, "a.md", Buffer.from("연차휴가는 입사 1년 후 15일이 부여된다."));
    const b = await documentService.upload(admin, id, "b.md", Buffer.from("출장비는 하루 5만원까지 지급한다."));
    await documentService.waitForIdle();
    expect(documentRepository.getCollection(id)!.embeddingModelId).toBe("test-embedding");
    expect(documentRepository.getCollection(id)!.chunkEmbeddingModels).toEqual(["test-embedding"]);

    // 이전 모델로 색인된 상태를 흉내 낸다(같은 차원이라 길이 검사로는 걸러지지 않음).
    database.db.prepare("UPDATE chunks SET embedding_model = 'old-model' WHERE collection_id = ?").run(id);
    documentRepository.setCollectionEmbedding(id, "old-model", 128);
    searchService.invalidate(id);

    const search = async () => (await searchService.search("연차휴가 부여 출장비 지급", { collectionIds: [id], signal: new AbortController().signal })).hits;
    expect((await search()).some((h) => h.matchedBy.includes("vector"))).toBe(false);

    // 문서 1건만 새 모델로 다시 색인 → 그 문서만 의미 검색에 쓰이고, 컬렉션 기록·재색인 안내는 유지
    documentService.reindexDocument(admin, a.id, false);
    await documentService.waitForIdle();
    const vectorHits = (await search()).filter((h) => h.matchedBy.includes("vector"));
    expect(vectorHits.length).toBeGreaterThan(0);
    expect(vectorHits.every((h) => h.chunk.documentId === a.id)).toBe(true);
    const partial = documentRepository.getCollection(id)!;
    expect(partial.embeddingModelId).toBe("old-model");
    expect(new Set(partial.chunkEmbeddingModels)).toEqual(new Set(["old-model", "test-embedding"]));
    expect(collectionNeedsReindex(partial, "test-embedding")).toBe(true);

    // 컬렉션 전체 재색인 후에는 기록이 바뀌고 안내가 사라진다.
    documentService.reindexCollection(admin, id);
    await documentService.waitForIdle();
    const done = documentRepository.getCollection(id)!;
    expect(done.embeddingModelId).toBe("test-embedding");
    expect(collectionNeedsReindex(done, "test-embedding")).toBe(false);
    expect((await search()).some((h) => h.chunk.documentId === b.id && h.matchedBy.includes("vector"))).toBe(true);
  });
});

// =============================================================================
// ③ 컬렉션 재색인 규칙
// =============================================================================

describe("컬렉션 재색인", () => {
  it("페이지가 없는 문서는 파싱부터 다시 하고, 상태를 대기로 바꾼다", async () => {
    const { admin, documentService, documentRepository, database } = createTestServices();
    const { id } = documentService.createCollection(admin, { name: "c", description: "", shared: false });
    const doc = await documentService.upload(admin, id, "a.md", Buffer.from("# 제목\n\n본문 내용입니다."));
    await documentService.waitForIdle();
    // 파싱에 실패해 페이지가 없는 문서 흉내
    database.db.prepare("DELETE FROM pages WHERE document_id = ?").run(doc.id);
    database.db.prepare("UPDATE documents SET page_count = 0, status = 'error' WHERE id = ?").run(doc.id);

    expect(documentService.reindexCollection(admin, id)).toEqual({ queued: 1, skipped: 0 });
    expect(["pending", "processing"]).toContain(documentService.getDocument(admin, doc.id).status);
    await documentService.waitForIdle();
    const after = documentService.getDocument(admin, doc.id);
    expect(after.status).toBe("ready");
    // rechunk였다면 페이지가 없어 청크도 0개 → full로 다시 파싱했음을 확인
    expect(after.pageCount).toBe(1);
    expect(documentRepository.getPages(doc.id)[0]!.text).toContain("본문 내용입니다.");
  });
});

// =============================================================================
// ④ ZIP 압축 해제 한도
// =============================================================================

describe("ZIP 압축 폭탄 방어", () => {
  // 2MB짜리 반복 문자열은 압축하면 수 KB에 불과하다.
  const bomb = zipSync({ "ppt/slides/slide1.xml": strToU8(`<p:sld>${"a".repeat(2 * MB)}</p:sld>`), "ppt/media/big.bin": new Uint8Array(3 * MB) });
  const small = { maxTotalBytes: 1 * MB, maxEntryBytes: 1 * MB };

  it("항목·전체 원본 크기가 한도를 넘으면 풀기 전에 거부한다", () => {
    expect(bomb.length).toBeLessThan(100_000);
    expect(() => readZipTextEntries(bomb, (n) => n.endsWith(".xml"), small)).toThrow(ZipTooLargeError);
    expect(() => assertZipWithinLimits(bomb, small)).toThrow("압축을 풀면 너무 큰 문서");
    // 필요한 항목만 세므로, 큰 미디어 항목은 한도 계산·압축 해제 대상이 아니다.
    const entries = readZipTextEntries(bomb, (n) => n.endsWith(".xml"), { maxTotalBytes: 3 * MB, maxEntryBytes: 3 * MB });
    expect([...entries.keys()]).toEqual(["ppt/slides/slide1.xml"]);
  });

  it("PPTX 파서가 한도를 적용하고, 업로드 한도에서 압축 해제 한도를 계산한다", async () => {
    const file = path.join(tempDir(), "bomb.pptx");
    fs.writeFileSync(file, bomb);
    await expect(parsePptx(file, small)).rejects.toThrow(ZipTooLargeError);
    expect(zipLimitsForUpload(100)).toEqual({ maxTotalBytes: 1000 * MB, maxEntryBytes: 256 * MB });
    expect(zipLimitsForUpload(1).maxTotalBytes).toBe(100 * MB);
    expect(zipLimitsForUpload(2000).maxTotalBytes).toBe(1024 * MB);
  });

  it("손상된 ZIP은 알기 쉬운 오류로 바꾼다", () => {
    expect(() => assertZipWithinLimits(new Uint8Array([1, 2, 3]))).toThrow("ZIP 형식");
  });
});

// =============================================================================
// ⑤ PDF 렌더링 캐시
// =============================================================================

describe("PDF 렌더링 캐시", () => {
  it("여러 페이지를 동시에 그려도 PDF는 한 번만 연다", async () => {
    const cache = new PdfRenderCache();
    const file = path.resolve("tests/fixtures/sample.pdf");
    try {
      const images = await Promise.all([cache.render(file, 1, 50), cache.render(file, 2, 50), cache.render(file, 1, 50)]);
      expect(images.every((png) => png.length > 0)).toBe(true);
      expect(cache.openCount).toBe(1);
    } finally {
      await cache.close();
    }
    await expect(cache.render(file, 1, 50)).rejects.toThrow("닫힌");
  });
});

// =============================================================================
// ⑥ 대기열·업로드 경합
// =============================================================================

describe("문서 처리 대기열", () => {
  it("처리 중인 문서의 작업은 끝날 때까지 미루고 동시에 두 번 처리하지 않는다", async () => {
    const { admin, documentService, embeddingProvider } = createTestServices({ config: { rag: { ingestConcurrency: 2 } } });
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    const original = embeddingProvider.embed.bind(embeddingProvider);
    embeddingProvider.embed = async (texts: string[]) => {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 50));
      inFlight -= 1;
      return original(texts);
    };
    const { id } = documentService.createCollection(admin, { name: "c", description: "", shared: false });
    await documentService.upload(admin, id, "a.md", Buffer.from("연차휴가 규정 본문입니다."));
    // 처리 중인 문서를 다시 대기열에 넣는다(재시작 복구 경로). 예전에는 두 번째 작업이 동시에 시작됐다.
    expect(documentService.resumeUnfinished()).toBe(1);
    await documentService.waitForIdle();
    expect(maxInFlight).toBe(1);
    // 미룬 작업도 처리가 끝난 뒤 실행된다.
    expect(calls).toBe(2);
  });

  it("같은 파일을 동시에 올리면 하나는 CONFLICT로 거부한다", async () => {
    const { admin, documentService } = createTestServices();
    const { id } = documentService.createCollection(admin, { name: "c", description: "", shared: false });
    const bytes = Buffer.from("동시 업로드 본문");
    const results = await Promise.allSettled([
      documentService.upload(admin, id, "a.txt", bytes),
      documentService.upload(admin, id, "b.txt", bytes),
    ]);
    await documentService.waitForIdle();
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected")!;
    expect(rejected.reason).toBeInstanceOf(AppError);
    expect((rejected.reason as AppError).code).toBe("CONFLICT");
    expect((rejected.reason as AppError).message).toMatch(/^이미 등록된 파일입니다: [ab]\.txt$/);
    expect(documentService.listDocuments(admin, id)).toHaveLength(1);
  });
});

// =============================================================================
// ⑦ 1글자 검색어
// =============================================================================

describe("1글자 검색어", () => {
  it("2글자 이상 단어가 없을 때만 1글자 단어를 쓴다", () => {
    expect(extractTerms("법")).toEqual(["법"]);
    expect(extractTerms("법, 세?")).toEqual(["법", "세"]);
    expect(extractTerms("세 금액")).toEqual(["금액"]);
    expect(extractTerms("?!")).toEqual([]);
  });

  it("한 음절 질의로도 단어 검색이 된다", async () => {
    const { admin, documentService, searchService } = createTestServices({ config: { embedding: { enabled: false } } });
    const { id } = documentService.createCollection(admin, { name: "c", description: "", shared: false });
    await documentService.upload(admin, id, "a.md", Buffer.from("법은 모든 사람에게 평등하다."));
    await documentService.waitForIdle();
    const { hits } = await searchService.search("법", { collectionIds: [id], signal: new AbortController().signal });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.matchedBy).toContain("word");
  });
});
