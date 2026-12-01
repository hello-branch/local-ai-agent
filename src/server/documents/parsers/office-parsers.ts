/**
 * 오피스 문서 파서: DOCX, XLSX, PPTX, HWPX
 * =============================================================================
 * - DOCX : mammoth(BSD-2)로 HTML 변환 → 제목·목록·표 구조를 살린 텍스트 (페이지 개념이 없어 1페이지)
 * - XLSX : exceljs(MIT)로 시트마다 마크다운 표로 변환 (시트 = 페이지)
 * - PPTX : pptx-parser.ts ([Phase 4] 슬라이드 순서·제목·표·발표자 노트, 슬라이드 = 페이지)
 * - HWPX : ZIP을 풀어 Contents/sectionN.xml의 <hp:t> 텍스트 (구역 = 페이지)
 *          HWPX는 한글 2014 이후의 개방형 형식(OWPML)이다. 바이너리 HWP는 지원하지 않는다.
 */
import fs from "node:fs/promises";
import { htmlToStructuredText, extractParagraphs } from "./xml-text";
import type { ParsedDocument } from "./types";
import { assertZipWithinLimits, DEFAULT_ZIP_LIMITS, readZipTextEntries, type ZipLimits } from "./zip-guard";

/** 파일을 읽어 ZIP 압축 해제 크기를 먼저 확인한다 (압축 폭탄 방어, zip-guard.ts 참고) */
async function readCheckedZip(filePath: string, limits: ZipLimits) {
  const buffer = await fs.readFile(filePath);
  assertZipWithinLimits(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength), limits);
  return buffer;
}

/** 파일 이름 끝의 숫자 기준 정렬 (slide2 < slide10) */
const byTrailingNumber = (a: string, b: string) =>
  Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0) - Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0);

// -----------------------------------------------------------------------------
// DOCX
// -----------------------------------------------------------------------------

export async function parseDocx(filePath: string, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<ParsedDocument> {
  // mammoth가 ZIP을 직접 풀기 전에 압축 해제 크기를 확인하고, 읽은 내용을 그대로 넘긴다(파일을 두 번 읽지 않게).
  const buffer = await readCheckedZip(filePath, limits);
  const mammoth = await import("mammoth");
  const { value: html } = await mammoth.convertToHtml({ buffer });
  return { pages: [{ pageNo: 1, text: htmlToStructuredText(html), ocrSource: null }] };
}

// -----------------------------------------------------------------------------
// XLSX
// -----------------------------------------------------------------------------

/** 시트당 최대 행 수 (아주 큰 시트는 앞부분만 색인; 수치 분석은 데이터 모드 사용) */
const MAX_ROWS_PER_SHEET = 5_000;

export async function parseXlsx(filePath: string, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<ParsedDocument> {
  // exceljs가 ZIP을 직접 풀기 전에 압축 해제 크기를 확인한다.
  // (exceljs의 load()는 옛 Buffer 타입만 받아 타입이 맞지 않으므로 파일 경로로 다시 읽게 한다)
  await readCheckedZip(filePath, limits);
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);

  const pages = workbook.worksheets.map((sheet, index) => {
    const lines: string[] = [`# 시트: ${sheet.name}`];
    let rowCount = 0;
    sheet.eachRow({ includeEmpty: false }, (row) => {
      rowCount += 1;
      if (rowCount > MAX_ROWS_PER_SHEET) return;
      // row.values는 1부터 시작하는 배열 (0번은 비어 있음)
      const values = (Array.isArray(row.values) ? row.values.slice(1) : []).map((cell) => {
        if (cell === null || cell === undefined) return "";
        if (cell instanceof Date) return cell.toISOString().slice(0, 10);
        if (typeof cell === "object") {
          // 수식·서식 있는 텍스트 셀은 결과값/텍스트를 사용
          const record = cell as { result?: unknown; text?: unknown; richText?: { text: string }[] };
          if (record.richText) return record.richText.map((r) => r.text).join("");
          if (record.result !== undefined) return String(record.result);
          if (record.text !== undefined) return String(record.text);
          return JSON.stringify(cell);
        }
        return String(cell);
      });
      lines.push(`| ${values.map((v) => v.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")).join(" | ")} |`);
    });
    if (rowCount > MAX_ROWS_PER_SHEET) lines.push(`(행이 많아 앞 ${MAX_ROWS_PER_SHEET}행만 색인했습니다. 전체 분석은 데이터 모드를 사용하세요.)`);
    return { pageNo: index + 1, text: lines.join("\n"), ocrSource: null };
  });
  return { pages };
}

// PPTX는 [Phase 4]에서 pptx-parser.ts로 분리했다(슬라이드 순서·제목·표·발표자 노트).
export { parsePptx } from "./pptx-parser";

// -----------------------------------------------------------------------------
// HWPX
// -----------------------------------------------------------------------------

export async function parseHwpx(filePath: string, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<ParsedDocument> {
  // 본문 구역(section*.xml)만 한도 안에서 푼다(이미지 등 BinData는 풀지 않음).
  const entries = readZipTextEntries(
    new Uint8Array(await fs.readFile(filePath)),
    (name) => /^Contents\/section\d+\.xml$/i.test(name),
    limits,
  );
  if (entries.size === 0) {
    throw new Error("HWPX 본문(Contents/section*.xml)을 찾을 수 없습니다. 한글에서 HWPX 형식으로 다시 저장해 보세요.");
  }
  const names = [...entries.keys()].sort(byTrailingNumber);
  const pages = names.map((name, index) => ({
    pageNo: index + 1,
    // 표 안의 셀도 <hp:p> 문단이므로 함께 추출된다.
    text: extractParagraphs(entries.get(name)!, "hp:p", "hp:t").join("\n"),
    ocrSource: null,
  }));
  return { pages };
}
