/**
 * 문서 파서 공통 타입 (설계서 §7.1 수집 파이프라인 "파싱")
 * =============================================================================
 * 파서는 파일을 "페이지" 단위 텍스트로 바꾼다.
 *   - PDF: 실제 페이지 / PPTX: 슬라이드 / XLSX: 시트 / HWPX: 구역(section) / 그 밖: 1페이지
 * 텍스트가 없는 페이지(스캔 PDF, 이미지)는 ocrSource를 채워 OCR 단계로 넘긴다.
 */

import type { ZipLimits } from "./zip-guard";

/** OCR할 이미지를 얻는 방법 */
export type OcrSource =
  /** PDF의 n번째 페이지를 이미지로 렌더링 */
  | { kind: "pdf-page"; filePath: string; pageNo: number }
  /** 이미지 파일(다중 페이지 TIFF면 frame 번호) */
  | { kind: "image"; filePath: string; frame: number };

export interface ParsedPage {
  pageNo: number;
  /** 추출한 텍스트 (마크다운 비슷한 형식: 제목은 "# ", 표는 "| a | b |") */
  text: string;
  /** OCR이 필요하면 이미지 출처, 아니면 null */
  ocrSource: OcrSource | null;
}

export interface ParsedDocument {
  pages: ParsedPage[];
}

/** 파서 옵션 */
export interface ParseOptions {
  /** 텍스트가 이 글자 수보다 적은 PDF 페이지는 OCR 대상 */
  minTextChars: number;
  signal: AbortSignal;
  /** ZIP 형식 문서(DOCX·XLSX·PPTX·HWPX)의 압축 해제 한도 (없으면 기본값) */
  zipLimits?: ZipLimits;
}
