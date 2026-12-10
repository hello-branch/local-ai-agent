/**
 * PDF 파서 + 페이지 렌더러 (pdfjs-dist, Apache-2.0)
 * =============================================================================
 * - 텍스트 추출: 페이지마다 텍스트 레이어를 읽는다.
 *   글자 수가 ocr.minTextChars보다 적으면 스캔 페이지로 보고 OCR 대상(ocrSource)으로 표시한다.
 * - 렌더링: OCR·검토 화면용으로 페이지를 PNG로 그린다(@napi-rs/canvas).
 *
 * 한국어 PDF는 CID 글꼴을 많이 쓰므로 CMap 파일(cmaps/)이 있어야 텍스트가 깨지지 않는다.
 * pdfjs-dist 패키지에 포함된 cmaps/·standard_fonts/ 폴더를 사용하며,
 * standalone 빌드에도 포함되도록 next.config.ts의 outputFileTracingIncludes에 등록했다.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import { getAppRoot } from "../../app-paths";
import { loadCanvas } from "../../native/native-module";
import path from "node:path";
import type { ParsedDocument, ParseOptions } from "./types";

/**
 * pdfjs-dist 패키지 폴더 (cmaps, standard_fonts 위치 계산용)
 * Next.js 서버 번들에서는 require.resolve()가 파일 경로 대신 webpack 모듈 번호를 돌려주므로,
 * 실제 node_modules 위치를 차례로 찾아본다.
 *   1) 현재 작업 폴더 (standalone 실행 시 .next/standalone)
 *   2) 앱 루트 (개발 실행 시 프로젝트 폴더)
 *   3) Node 기본 해석 (테스트 등 번들 밖에서 실행할 때)
 */
function pdfjsDir(): string {
  const candidates = [
    path.join(process.cwd(), "node_modules", "pdfjs-dist"),
    path.join(getAppRoot(), "node_modules", "pdfjs-dist"),
  ];
  for (const dir of candidates) {
    if (existsSync(path.join(dir, "cmaps"))) return dir;
  }
  const resolved: unknown = createRequire(import.meta.url).resolve("pdfjs-dist/package.json");
  if (typeof resolved === "string") return path.dirname(resolved);
  throw new Error("pdfjs-dist 패키지 폴더(cmaps)를 찾을 수 없습니다.");
}

/** pdfjs는 폴더 경로가 "/"로 끝나야 한다. */
const asDirUrl = (dir: string) => `${dir.split(path.sep).join("/")}/`;

/** pdfjs 모듈 (Node용 legacy 빌드, 처음 한 번만 불러옴) */
async function loadPdfjs() {
  return import("pdfjs-dist/legacy/build/pdf.mjs");
}

/** PDF 문서 열기. 다 쓴 뒤 task.destroy()로 작업자(worker)와 메모리를 정리해야 한다. */
async function openPdf(filePath: string) {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(await fs.readFile(filePath));
  const base = pdfjsDir();
  const task = pdfjs.getDocument({
    data,
    cMapUrl: asDirUrl(path.join(base, "cmaps")),
    cMapPacked: true,
    standardFontDataUrl: asDirUrl(path.join(base, "standard_fonts")),
    // 보안: PDF 안의 XFA 양식 스크립트는 처리하지 않음
    enableXfa: false,
    // 콘솔 경고 최소화
    verbosity: 0,
  });
  return { task, pdf: await task.promise };
}

/** 텍스트 항목을 줄 단위로 이어 붙인다. (hasEOL = 줄 끝) */
interface TextItemLike {
  str?: string;
  hasEOL?: boolean;
}

export async function parsePdf(filePath: string, options: ParseOptions): Promise<ParsedDocument> {
  const { task, pdf } = await openPdf(filePath);
  try {
    const pages = [];
    for (let pageNo = 1; pageNo <= pdf.numPages; pageNo += 1) {
      if (options.signal.aborted) throw options.signal.reason;
      const page = await pdf.getPage(pageNo);
      const content = await page.getTextContent();
      const text = (content.items as TextItemLike[])
        .map((item) => (item.str ?? "") + (item.hasEOL ? "\n" : ""))
        .join("")
        .replace(/[ \t]+\n/g, "\n")
        .trim();
      page.cleanup();
      // 공백을 뺀 글자 수로 판단 (머리글·쪽번호만 있는 스캔 페이지도 OCR 대상)
      const meaningful = text.replace(/\s/g, "").length;
      pages.push({
        pageNo,
        text,
        ocrSource: meaningful < options.minTextChars ? { kind: "pdf-page" as const, filePath, pageNo } : null,
      });
    }
    return { pages };
  } finally {
    await task.destroy();
  }
}

/** 열린 PDF 문서 (pdfjs PDFDocumentProxy) */
type OpenedPdf = Awaited<ReturnType<typeof openPdf>>["pdf"];

/**
 * PDF 페이지를 PNG로 렌더링 (한 장만 필요할 때. 문서를 열고 그린 뒤 바로 닫는다)
 * 여러 페이지를 그릴 때는 PdfRenderCache를 써서 문서를 한 번만 열 것.
 * @param dpi 해상도 (PDF 기본 단위는 72DPI이므로 배율 = dpi / 72)
 */
export async function renderPdfPage(filePath: string, pageNo: number, dpi: number): Promise<Buffer> {
  const { task, pdf } = await openPdf(filePath);
  try {
    return await renderOpenedPage(pdf, pageNo, dpi);
  } finally {
    await task.destroy();
  }
}

/**
 * 여러 페이지 렌더링용 PDF 캐시 (문서 1건의 OCR 한 번 동안 사용)
 * =============================================================================
 * 페이지마다 PDF를 다시 읽고 파싱하면 (페이지 수 × 파일 크기)만큼 느려진다.
 * 경로별로 문서를 한 번만 열어 두고, 끝나면 close()로 모두 닫는다.
 *   - 동시에 여러 작업자(ocr.workers)가 요청해도 여는 작업(Promise)을 공유해 한 번만 연다.
 *   - pdfjs는 한 문서의 서로 다른 페이지를 동시에 그릴 수 있다.
 *   - close()는 진행 중인 렌더링이 모두 끝난 뒤(작업자가 모두 멈춘 뒤) 호출해야 한다.
 */
export class PdfRenderCache {
  private readonly documents = new Map<string, ReturnType<typeof openPdf>>();
  private closed = false;
  /** 실제로 PDF를 연 횟수 (테스트·진단용) */
  openCount = 0;

  async render(filePath: string, pageNo: number, dpi: number): Promise<Buffer> {
    if (this.closed) throw new Error("이미 닫힌 PDF 렌더링 캐시입니다.");
    let opening = this.documents.get(filePath);
    if (!opening) {
      this.openCount += 1;
      opening = openPdf(filePath);
      // 열기에 실패하면 다음 요청이 다시 시도할 수 있도록 지운다(실패한 Promise를 계속 재사용하지 않게).
      opening.catch(() => {
        if (this.documents.get(filePath) === opening) this.documents.delete(filePath);
      });
      this.documents.set(filePath, opening);
    }
    const { pdf } = await opening;
    return renderOpenedPage(pdf, pageNo, dpi);
  }

  /** 열어 둔 문서를 모두 닫는다 (실패해도 나머지는 계속 닫는다) */
  async close(): Promise<void> {
    this.closed = true;
    const pending = [...this.documents.values()];
    this.documents.clear();
    await Promise.allSettled(
      pending.map(async (opening) => {
        const { task } = await opening;
        await task.destroy();
      }),
    );
  }
}

/** 열린 문서의 한 페이지를 PNG로 */
async function renderOpenedPage(pdf: OpenedPdf, pageNo: number, dpi: number): Promise<Buffer> {
  if (pageNo < 1 || pageNo > pdf.numPages) throw new Error(`페이지 번호가 범위를 벗어났습니다: ${pageNo}/${pdf.numPages}`);
  const page = await pdf.getPage(pageNo);
  try {
    const viewport = page.getViewport({ scale: dpi / 72 });
    // 네이티브 모듈이라 처음 그릴 때 불러온다. 차단·누락 시 원인을 알 수 있는 오류로 바뀐다.
    const { createCanvas } = await loadCanvas();
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const context = canvas.getContext("2d");
    // 투명 배경은 OCR 정확도를 떨어뜨리므로 흰 바탕을 깐다.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    // pdfjs의 Canvas 타입은 브라우저 DOM 기준이라 Node용 캔버스와 형식이 다르다. 실제 동작은 호환된다.
    await page.render({
      canvas: canvas as unknown as HTMLCanvasElement,
      canvasContext: context as unknown as CanvasRenderingContext2D,
      viewport,
    }).promise;
    return canvas.toBuffer("image/png");
  } finally {
    // 페이지별 렌더링 자원(글꼴·이미지 캐시) 정리. 문서는 캐시가 닫을 때 정리된다.
    page.cleanup();
  }
}
