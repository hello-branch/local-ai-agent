/**
 * 문서 파서 진입점 – 확장자에 맞는 파서 선택
 * =============================================================================
 * 지원 형식은 src/shared/schemas/document.ts의 SUPPORTED_DOCUMENT_EXTENSIONS와 맞춘다.
 *
 * sharp는 이미지 파일을 처리할 때만 불러온다(loadSharp). Windows 보안 정책이 sharp를 막아도
 * 이미지가 아닌 문서(txt·docx·xlsx·hwpx 등)는 그대로 처리된다.
 */
import path from "node:path";
import { loadSharp } from "../../native/native-module";
import { readTextFile } from "../../tools/builtin/text-file";
import { parseDocx, parseHwpx, parsePptx, parseXlsx } from "./office-parsers";
import { parsePdf } from "./pdf-parser";
import type { ParsedDocument, ParseOptions } from "./types";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp"]);

/** 이미지 파일: 텍스트는 없고 페이지(프레임)마다 OCR 대상 */
async function parseImage(filePath: string): Promise<ParsedDocument> {
  // 다중 페이지 TIFF는 프레임마다 1페이지로 처리
  const sharp = await loadSharp();
  const metadata = await sharp(filePath).metadata();
  const frames = Math.max(1, metadata.pages ?? 1);
  return {
    pages: Array.from({ length: frames }, (_, frame) => ({
      pageNo: frame + 1,
      text: "",
      ocrSource: { kind: "image" as const, filePath, frame },
    })),
  };
}

/** 일반 텍스트(코드·마크다운·CSV 등): UTF-8 / CP949 자동 판별, 1페이지 */
async function parseText(filePath: string): Promise<ParsedDocument> {
  const decoded = await readTextFile(filePath);
  if (!decoded) throw new Error("텍스트가 아닌(바이너리) 파일입니다.");
  return { pages: [{ pageNo: 1, text: decoded.text, ocrSource: null }] };
}

export async function parseDocument(filePath: string, options: ParseOptions): Promise<ParsedDocument> {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".pdf":
      return parsePdf(filePath, options);
    case ".docx":
      return parseDocx(filePath, options.zipLimits);
    case ".xlsx":
      return parseXlsx(filePath, options.zipLimits);
    case ".pptx":
      return parsePptx(filePath, options.zipLimits);
    case ".hwpx":
      return parseHwpx(filePath, options.zipLimits);
    case ".hwp":
      throw new Error("HWP(바이너리) 문서는 지원하지 않습니다. 한글에서 '다른 이름으로 저장 → HWPX'로 변환해 업로드하세요.");
    default:
      return IMAGE_EXTENSIONS.has(ext) ? parseImage(filePath) : parseText(filePath);
  }
}
