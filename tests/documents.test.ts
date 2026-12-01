/**
 * 문서 수집·OCR·검색 테스트 (Phase 2)
 * =============================================================================
 * 메모리 DB + 가짜 임베딩 + 가짜 OCR로 수집 파이프라인 전체를 검증한다.
 *   업로드 → 파싱(TXT/CP949/MD/PDF/DOCX/XLSX/PPTX/HWPX/이미지) → OCR → 청킹 → 임베딩 → 하이브리드 검색
 * 오피스 문서는 테스트 안에서 최소 구조의 ZIP을 직접 만들어 사용한다.
 */
import fs from "node:fs";
import ExcelJS from "exceljs";
import { strToU8, zipSync } from "fflate";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { chunkPages } from "@/server/documents/chunker";
import { parseTesseractTsv } from "@/server/documents/ocr/ocr-engine";
import { buildTrigramQuery, buildWordQuery, extractTerms } from "@/server/services/search-service";
import { createTestServices, FakeOcrEngine } from "./helpers";

// ---- 테스트용 문서 만들기 ------------------------------------------------------

function makeDocx(paragraphs: string[]): Buffer {
  const body = paragraphs
    .map((p, i) =>
      i === 0
        ? `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${p}</w:t></w:r></w:p>`
        : `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`,
    )
    .join("");
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      ),
      "_rels/.rels": strToU8(
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      ),
      "word/document.xml": strToU8(
        `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
      ),
    }),
  );
}

function makeHwpx(paragraphs: string[]): Buffer {
  const xml = `<?xml version="1.0"?><hs:sec xmlns:hs="h" xmlns:hp="p">${paragraphs
    .map((p) => `<hp:p id="1"><hp:run><hp:t>${p}</hp:t></hp:run></hp:p>`)
    .join("")}</hs:sec>`;
  return Buffer.from(zipSync({ mimetype: strToU8("application/hwp+zip"), "Contents/section0.xml": strToU8(xml) }));
}

function makePptx(slides: string[][]): Buffer {
  const files: Record<string, Uint8Array> = {};
  slides.forEach((lines, i) => {
    files[`ppt/slides/slide${i + 1}.xml`] = strToU8(
      `<p:sld xmlns:a="a" xmlns:p="p">${lines.map((l) => `<a:p><a:r><a:t>${l}</a:t></a:r></a:p>`).join("")}</p:sld>`,
    );
  });
  return Buffer.from(zipSync(files));
}

async function makeXlsx(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("예산");
  sheet.addRow(["부서", "예산"]);
  sheet.addRow(["개발팀", 1200]);
  sheet.addRow(["인사팀", 800]);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** 글자 없는 흰 이미지 (OCR 대상) */
const blankPng = () => sharp({ create: { width: 200, height: 100, channels: 3, background: "#ffffff" } }).png().toBuffer();

// -----------------------------------------------------------------------------

describe("문서 파싱·수집", () => {
  it("여러 형식을 파싱해 페이지·청크로 저장한다", async () => {
    // 테스트 PDF는 페이지당 글자가 적어(24자) 기본 기준(30자)이면 스캔 페이지로 판정되므로 기준을 낮춘다.
    const { admin, documentService, documentRepository } = createTestServices({ config: { ocr: { minTextChars: 10 } } });
    const collection = documentService.createCollection(admin, { name: "테스트", description: "", shared: false });
    // "한글 문서" EUC-KR 바이트 + ASCII
    const cp949 = Buffer.concat([Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]), Buffer.from(" cp949 text file")]);

    const uploads: [string, Buffer][] = [
      ["규정.md", Buffer.from("# 휴가 규정\n\n연차휴가는 입사 1년 후 15일이 부여된다.\n\n## 이월\n\n미사용 연차는 다음 해로 이월할 수 없다.")],
      ["legacy.txt", cp949],
      ["sample.pdf", fs.readFileSync("tests/fixtures/sample.pdf")],
      ["복무.docx", makeDocx(["복무 규정", "출근 시간은 오전 9시이다."])],
      ["안내.hwpx", makeHwpx(["재택근무는 주 2회까지 가능하다.", "신청은 전날까지 한다."])],
      ["발표.pptx", makePptx([["1분기 실적"], ["매출 120억 달성"]])],
      ["예산.xlsx", await makeXlsx()],
    ];
    for (const [name, bytes] of uploads) await documentService.upload(admin, collection.id, name, bytes);
    await documentService.waitForIdle();

    const docs = documentService.listDocuments(admin, collection.id);
    expect(docs.every((d) => d.status === "ready"), JSON.stringify(docs.map((d) => [d.fileName, d.status, d.errorMessage]))).toBe(true);

    const byName = (name: string) => docs.find((d) => d.fileName === name)!;
    const text = (name: string) => documentRepository.getPages(byName(name).id).map((p) => p.text).join("\n");
    expect(text("legacy.txt")).toContain("한글");
    expect(byName("sample.pdf").pageCount).toBe(2);
    expect(text("sample.pdf")).toContain("Carry over rules");
    expect(text("복무.docx")).toContain("# 복무 규정");
    expect(text("안내.hwpx")).toContain("재택근무는 주 2회까지");
    expect(byName("발표.pptx").pageCount).toBe(2);
    expect(text("예산.xlsx")).toContain("| 개발팀 | 1200 |");

    // 마크다운 제목이 청크 heading으로 기록된다.
    const mdChunks = documentRepository.getNeighborChunks(byName("규정.md").id, 0, 5);
    expect(mdChunks[0]?.heading).toContain("휴가 규정");
  });

  it("중복 파일·HWP·지원하지 않는 형식은 거부한다", async () => {
    const { admin, documentService } = createTestServices();
    const { id } = documentService.createCollection(admin, { name: "c", description: "", shared: false });
    await documentService.upload(admin, id, "a.txt", Buffer.from("내용"));
    await expect(documentService.upload(admin, id, "b.txt", Buffer.from("내용"))).rejects.toThrow("이미 등록된");
    await expect(documentService.upload(admin, id, "x.hwp", Buffer.from("x"))).rejects.toThrow("HWPX");
    await expect(documentService.upload(admin, id, "x.exe", Buffer.from("x"))).rejects.toThrow("지원하지 않는");
    await documentService.waitForIdle();
  });
});

describe("OCR", () => {
  it("이미지 문서는 OCR로 텍스트를 얻는다", async () => {
    const { admin, documentService, documentRepository, ocrEngine } = createTestServices();
    const { id } = documentService.createCollection(admin, { name: "스캔", description: "", shared: false });
    const doc = await documentService.upload(admin, id, "scan.png", await blankPng());
    await documentService.waitForIdle();

    const pages = documentRepository.getPages(doc.id);
    expect(ocrEngine.calls).toBe(1);
    expect(pages[0]).toMatchObject({ source: "ocr", ocrConfidence: 91, needsReview: false });
    expect(documentService.getDocument(admin, doc.id).ocrPageCount).toBe(1);
  });

  it("신뢰도가 낮으면 검토 필요로 표시하고, 수정하면 검토 완료·재색인된다", async () => {
    const { admin, documentService, searchService } = createTestServices({
      ocr: new FakeOcrEngine({ text: "흐릿한 글자 연차 15일", confidence: 42 }),
    });
    const { id } = documentService.createCollection(admin, { name: "스캔", description: "", shared: false });
    const doc = await documentService.upload(admin, id, "blur.png", await blankPng());
    await documentService.waitForIdle();

    expect(documentService.getDocument(admin, doc.id).reviewPageCount).toBe(1);
    expect(documentService.getPages(admin, doc.id, true)).toHaveLength(1);

    documentService.updatePage(admin, doc.id, 1, "선명하게 고친 글자: 연차휴가 20일");
    await documentService.waitForIdle();
    expect(documentService.getDocument(admin, doc.id).reviewPageCount).toBe(0);
    const result = await searchService.search("연차휴가", { signal: new AbortController().signal });
    expect(result.hits[0]?.chunk.text).toContain("20일");
  });

  it("OCR 엔진이 없으면 빈 페이지·검토 필요로 남기고 수집은 끝낸다", async () => {
    const { admin, documentService } = createTestServices({ ocr: new FakeOcrEngine(undefined, "Tesseract 없음") });
    const { id } = documentService.createCollection(admin, { name: "스캔", description: "", shared: false });
    const doc = await documentService.upload(admin, id, "scan.png", await blankPng());
    await documentService.waitForIdle();
    const info = documentService.getDocument(admin, doc.id);
    expect(info.status).toBe("ready");
    expect(info.reviewPageCount).toBe(1);
    expect(info.errorMessage).toContain("추출된 텍스트가 없습니다");
  });

  it("Tesseract TSV 출력을 줄·문단 구조와 신뢰도로 해석한다", () => {
    const header = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
    const row = (b: number, p: number, l: number, w: number, conf: number, text: string) =>
      `5\t1\t${b}\t${p}\t${l}\t${w}\t0\t0\t0\t0\t${conf}\t${text}`;
    const tsv = [header, row(1, 1, 1, 1, 90, "연차휴가는"), row(1, 1, 1, 2, 80, "15일"), row(1, 2, 1, 1, 70, "다음 문단")].join("\n");
    const result = parseTesseractTsv(tsv);
    expect(result.text).toBe("연차휴가는 15일\n\n다음 문단");
    expect(result.confidence).toBeGreaterThan(70);
    expect(result.confidence).toBeLessThan(90);
  });

  it("PDF 페이지를 PNG로 렌더링한다 (검토 화면)", async () => {
    const { admin, documentService } = createTestServices();
    const { id } = documentService.createCollection(admin, { name: "pdf", description: "", shared: false });
    const doc = await documentService.upload(admin, id, "sample.pdf", fs.readFileSync("tests/fixtures/sample.pdf"));
    await documentService.waitForIdle();
    const png = await documentService.renderPageImage(admin, doc.id, 1);
    expect(png.subarray(1, 4).toString()).toBe("PNG");
  });
});

describe("청킹·검색", () => {
  it("청크는 목표 크기를 지키고 앞 청크 끝을 겹쳐 넣는다", () => {
    const paragraph = (n: number) => `${n}번 문단입니다. ${"내용 ".repeat(60)}`;
    const chunks = chunkPages(
      [{ pageNo: 1, text: Array.from({ length: 8 }, (_, i) => paragraph(i)).join("\n\n"), ocr: false, ocrConfidence: null }],
      { chunkTokens: 200, overlapRatio: 0.15 },
    );
    expect(chunks.length).toBeGreaterThan(2);
    // 두 번째 청크는 첫 청크의 끝부분으로 시작한다(겹침).
    const tail = chunks[0]!.text.slice(-20);
    expect(chunks[1]!.text.slice(0, 400)).toContain(tail.trim().slice(-10));
  });

  it("검색어 처리: 조사 대응 접두어 질의, 3글자 이상만 trigram", () => {
    const terms = extractTerms("연차 이월은 가능한가요?");
    expect(terms).toEqual(["연차", "이월은", "가능한가요"]);
    expect(buildWordQuery(terms)).toBe('"연차"* OR "이월은"* OR "가능한가요"*');
    expect(buildTrigramQuery(terms)).toBe('"이월은" OR "가능한가요"');
    // 따옴표가 섞여도 FTS 질의 문법이 깨지지 않는다.
    expect(buildWordQuery(['a"b'])).toBe('"a""b"*');
  });

  it("하이브리드 검색: 조사가 붙은 어절도 찾고, 컬렉션으로 범위를 좁힌다", async () => {
    const { admin, documentService, searchService, documentRepository } = createTestServices();
    const hr = documentService.createCollection(admin, { name: "인사", description: "", shared: false });
    const it = documentService.createCollection(admin, { name: "전산", description: "", shared: false });
    await documentService.upload(admin, hr.id, "휴가.md", Buffer.from("연차휴가는 입사 1년 후 15일이 부여된다. 미사용 연차는 이월되지 않는다."));
    await documentService.upload(admin, it.id, "보안.md", Buffer.from("비밀번호는 90일마다 변경한다. USB 저장장치 사용은 금지된다."));
    await documentService.waitForIdle();
    const signal = new AbortController().signal;

    const all = await searchService.search("연차 이월", { signal });
    expect(all.hits[0]?.chunk.documentName).toBe("휴가.md");
    expect(all.hits[0]?.matchedBy).toContain("word");
    expect(all.hits[0]?.matchedBy).toContain("vector");

    const scoped = await searchService.search("연차", { collectionIds: [it.id], signal });
    expect(scoped.hits.every((h) => h.chunk.collectionId === it.id)).toBe(true);

    // 문서를 지우면 전문 검색 색인에서도 사라진다(트리거).
    const doc = documentService.listDocuments(admin, hr.id)[0]!;
    await documentService.deleteDocument(admin, doc.id);
    expect(documentRepository.fullTextSearch("chunks_fts_word", '"연차"*', [hr.id], 10)).toHaveLength(0);
  });
});
