/**
 * OCR·검토용 페이지 이미지 만들기
 * =============================================================================
 * - PDF 페이지 → 지정 DPI로 렌더링 (pdf-parser.renderPdfPage)
 * - 이미지 파일 → 해당 프레임 추출 (다중 페이지 TIFF 지원)
 *
 * OCR 전처리 (sharp, Apache-2.0)
 *   흑백 변환 → 명암 정규화(normalize) 로 글자와 배경의 대비를 높인다.
 *   이진화는 Tesseract 내부(Otsu 이진화)에 맡긴다.
 *   [Phase 4] 기울기 보정: 축소 이미지로 각도를 추정(deskew.ts)해 0.3° 이상이면 원본을 반대로 돌린다.
 *   sharp는 처음 쓸 때 불러온다(native-module.ts, Windows 보안 정책 차단 대비).
 */
import { loadSharp } from "../../native/native-module";
import type { OcrSource } from "../parsers/types";
import { renderPdfPage, type PdfRenderCache } from "../parsers/pdf-parser";
import { estimateSkewAngle } from "./deskew";

/** 각도 추정에 쓰는 축소 이미지 폭(px) – 클수록 정확하지만 느리다 */
const SKEW_ANALYSIS_WIDTH = 1_000;
/** 이보다 작은 기울기는 보정하지 않는다(회전 시 보간으로 글자가 오히려 흐려짐) */
const MIN_CORRECT_DEG = 0.3;

/** OCR 전처리 옵션 */
export interface OcrImageOptions {
  deskew: boolean;
  maxDeskewDeg: number;
}

/** OCR 입력 이미지와 보정한 각도 */
export interface OcrImage {
  image: Buffer;
  /** 보정한 기울기(도). 보정하지 않았으면 0 */
  skewDeg: number;
}

/**
 * 원본 페이지 이미지(PNG) – 검토 화면 표시용
 * @param pdfCache 여러 페이지를 연달아 그릴 때 PDF를 한 번만 열도록 공유하는 캐시 (없으면 매번 열고 닫음)
 */
export async function renderSourceImage(source: OcrSource, dpi: number, pdfCache?: PdfRenderCache): Promise<Buffer> {
  if (source.kind === "pdf-page") {
    return pdfCache ? pdfCache.render(source.filePath, source.pageNo, dpi) : renderPdfPage(source.filePath, source.pageNo, dpi);
  }
  const sharp = await loadSharp();
  return sharp(source.filePath, { page: source.frame }).png().toBuffer();
}

/** OCR 입력 이미지: 원본 + 전처리(흑백·대비, [Phase 4] 기울기 보정) */
export async function renderOcrImage(
  source: OcrSource,
  dpi: number,
  options: OcrImageOptions = { deskew: false, maxDeskewDeg: 10 },
  pdfCache?: PdfRenderCache,
): Promise<OcrImage> {
  const original = await renderSourceImage(source, dpi, pdfCache);
  const sharp = await loadSharp();
  const prepared = await sharp(original).flatten({ background: "#ffffff" }).grayscale().normalize().png().toBuffer();
  if (!options.deskew) return { image: prepared, skewDeg: 0 };

  const skewDeg = await detectSkew(prepared, options.maxDeskewDeg);
  if (Math.abs(skewDeg) < MIN_CORRECT_DEG) return { image: prepared, skewDeg: 0 };
  // 반대 방향으로 돌려 바로 세운다. 회전으로 생긴 모서리는 흰색으로 채운다.
  const image = await sharp(prepared).rotate(-skewDeg, { background: "#ffffff" }).png().toBuffer();
  return { image, skewDeg };
}

/** 이미지의 기울기(도) 추정 */
export async function detectSkew(image: Buffer, maxDeg: number): Promise<number> {
  const sharp = await loadSharp();
  const meta = await sharp(image).metadata();
  const width = Math.min(SKEW_ANALYSIS_WIDTH, meta.width ?? SKEW_ANALYSIS_WIDTH);
  const { data, info } = await sharp(image).resize({ width }).grayscale().raw().toBuffer({ resolveWithObject: true });
  return estimateSkewAngle(new Uint8Array(data.buffer, data.byteOffset, data.length), info.width, info.height, maxDeg);
}
