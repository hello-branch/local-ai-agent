/**
 * 코드 리뷰(중간) OCR 검토 흐름 회귀 테스트
 * =============================================================================
 * C-2. 재색인 중 다른 페이지 저장 → CONFLICT 없이 저장되고, 최종 색인에 두 수정이 모두 들어간다.
 *      파싱부터 다시 하는 작업(full) 중에는 여전히 거부한다(페이지를 덮어쓰므로).
 * C-3. 저장 후 화면의 페이지 목록을 갱신해 [이전]으로 돌아가도 고친 텍스트가 보인다.
 */
import { describe, expect, it } from "vitest";
import { isAppError } from "@/server/errors";
import type { PageInfo } from "@/shared/schemas/document";
import { applySavedPage } from "@/stores/documents-store";
import { createTestServices } from "./helpers";

/** 임베딩 호출을 멈춰 두는 관문: 처리 중(processing) 상태를 테스트에서 붙잡는다. */
function gateEmbedding(embeddingProvider: ReturnType<typeof createTestServices>["embeddingProvider"]) {
  const original = embeddingProvider.embed.bind(embeddingProvider);
  let release: () => void = () => undefined;
  let entered: () => void = () => undefined;
  let blocked = true;
  const enteredPromise = new Promise<void>((resolve) => (entered = resolve));
  const releasePromise = new Promise<void>((resolve) => (release = resolve));
  embeddingProvider.embed = async (texts: string[]) => {
    if (blocked) {
      blocked = false; // 첫 호출만 멈춘다
      entered();
      await releasePromise;
    }
    return original(texts);
  };
  return { entered: enteredPromise, release: () => release() };
}

async function setupTwoPageDoc() {
  const services = createTestServices();
  const { admin, documentService, documentRepository } = services;
  const { id } = documentService.createCollection(admin, { name: "스캔", description: "", shared: false });
  const doc = await documentService.upload(admin, id, "scan.txt", Buffer.from("임시 본문"));
  await documentService.waitForIdle();
  // OCR 검토가 필요한 2쪽 문서로 만든다.
  documentRepository.replacePages(doc.id, [
    { pageNo: 1, text: "연차휴가 흐릿한 OCR 첫쪽", source: "ocr", ocrConfidence: 40, needsReview: true },
    { pageNo: 2, text: "병가 흐릿한 OCR 둘째쪽", source: "ocr", ocrConfidence: 40, needsReview: true },
  ]);
  return { ...services, doc };
}

function chunkText(services: ReturnType<typeof createTestServices>, documentId: string): string {
  const rows = services.database.db.prepare("SELECT text FROM chunks WHERE document_id = ? ORDER BY chunk_index").all(documentId) as unknown as {
    text: string;
  }[];
  return rows.map((r) => r.text).join("\n");
}

describe("C-2 OCR 검토 저장 중 재색인", () => {
  it("재색인이 실행 중이어도 다른 페이지를 저장할 수 있고, 최종 색인에 두 수정이 모두 들어간다", async () => {
    const services = await setupTwoPageDoc();
    const { admin, doc, documentService, documentRepository, embeddingProvider } = services;
    const gate = gateEmbedding(embeddingProvider);

    documentService.updatePage(admin, doc.id, 1, "사람이 고친 첫쪽 연차휴가");
    await gate.entered;
    expect(documentService.getDocument(admin, doc.id).status).toBe("processing");

    // 1쪽 재색인이 진행 중인 상태에서 2쪽 저장 (예전에는 CONFLICT)
    expect(() => documentService.updatePage(admin, doc.id, 2, "사람이 고친 둘째쪽 병가")).not.toThrow();
    // 한 번 더 저장해도 대기 작업은 1건으로 합쳐진다.
    documentService.updatePage(admin, doc.id, 2, "사람이 고친 둘째쪽 병가 최종");

    gate.release();
    await documentService.waitForIdle();

    const pages = documentRepository.getPages(doc.id);
    expect(pages.map((p) => [p.text, p.source, p.needsReview])).toEqual([
      ["사람이 고친 첫쪽 연차휴가", "manual", false],
      ["사람이 고친 둘째쪽 병가 최종", "manual", false],
    ]);
    const indexed = chunkText(services, doc.id);
    expect(indexed).toContain("사람이 고친 첫쪽 연차휴가");
    expect(indexed).toContain("사람이 고친 둘째쪽 병가 최종");
    expect(indexed).not.toContain("흐릿한 OCR");
    expect(documentService.getDocument(admin, doc.id).status).toBe("ready");
    // 첫 재색인(관문) + 뒤이은 재색인 1번 (중복 등록이 합쳐짐)
    expect(embeddingProvider.calls).toBeLessThanOrEqual(3);
  });

  it("재색인이 끝나기 전에는 대기 중인 후속 재색인이 있으면 ready로 바꾸지 않는다", async () => {
    const services = await setupTwoPageDoc();
    const { admin, doc, documentService, embeddingProvider } = services;
    const gate = gateEmbedding(embeddingProvider);
    documentService.updatePage(admin, doc.id, 1, "첫쪽 수정");
    await gate.entered;
    documentService.updatePage(admin, doc.id, 2, "둘째쪽 수정");
    // 실행 중인 작업은 그대로 processing
    expect(documentService.getDocument(admin, doc.id).status).toBe("processing");
    gate.release();
    await documentService.waitForIdle();
    expect(documentService.getDocument(admin, doc.id).status).toBe("ready");
  });

  it("파싱부터 다시 하는 작업(full)이 실행 중이거나 대기 중이면 여전히 거부한다", async () => {
    const services = await setupTwoPageDoc();
    const { admin, doc, documentService, documentRepository, embeddingProvider } = services;
    const gate = gateEmbedding(embeddingProvider);

    documentService.reindexDocument(admin, doc.id, true);
    await gate.entered;
    let error: unknown = null;
    try {
      documentService.updatePage(admin, doc.id, 1, "사람이 고친 첫쪽");
    } catch (e) {
      error = e;
    }
    expect(isAppError(error) && error.code === "CONFLICT").toBe(true);
    gate.release();
    await documentService.waitForIdle();
    // 다시 파싱한 결과가 남고, 거부된 수정은 반영되지 않았다.
    expect(documentRepository.getPages(doc.id).some((p) => p.source === "manual")).toBe(false);

    // 대기 중인 full 작업도 거부 (동시 처리 수 0으로 대기열에 붙잡아 둔다)
    services.configService.get().rag.ingestConcurrency = 0;
    documentService.reindexDocument(admin, doc.id, true);
    expect(() => documentService.updatePage(admin, doc.id, 1, "사람이 고친 첫쪽")).toThrow(/파싱부터 다시 처리 중/);
  });
});

describe("C-3 OCR 검토 화면 상태 갱신", () => {
  const pages: PageInfo[] = [
    { pageNo: 1, text: "OCR 첫쪽", source: "ocr", ocrConfidence: 40, needsReview: true, vlmStatus: null },
    { pageNo: 2, text: "OCR 둘째쪽", source: "ocr", ocrConfidence: 50, needsReview: true },
  ];

  it("저장한 페이지만 사람이 고친 텍스트·manual·검토 완료로 바꾼다", () => {
    const next = applySavedPage(pages, 1, "사람이 고친 첫쪽");
    expect(next[0]).toEqual({ pageNo: 1, text: "사람이 고친 첫쪽", source: "manual", ocrConfidence: 40, needsReview: false, vlmStatus: null });
    expect(next[1]).toBe(pages[1]);
    // 원본 배열은 바꾸지 않는다(React 상태 갱신)
    expect(pages[0]!.text).toBe("OCR 첫쪽");
    expect(next).not.toBe(pages);
  });

  it("목록에 없는 페이지 번호면 그대로 둔다", () => {
    expect(applySavedPage(pages, 9, "x")).toEqual(pages);
  });
});
