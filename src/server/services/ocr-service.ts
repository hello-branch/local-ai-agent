/**
 * OcrService – 스캔 페이지 OCR (설계서 §7.4)
 * =============================================================================
 * 처리 흐름 (페이지마다)
 *   렌더링(300DPI) → 전처리(흑백·대비·[Phase 4] 기울기 보정) → Tesseract → 신뢰도 판정
 *   - 평균 신뢰도 ≥ ocr.minConfidence → 확정
 *   - 미만 → "검토 필요"로 표시 (문서 화면의 OCR 검토에서 원본과 비교해 수정)
 *            [Phase 4] VLM 보정이 켜져 있으면 OcrCorrectionService가 나중에 다시 읽어 본다.
 *
 * 동시 작업 수는 ocr.workers(기본 2). OCR은 CPU를 많이 쓰므로 채팅 추론이 느려지지 않게 작게 둔다.
 * OCR 엔진이 없거나 꺼져 있으면 해당 페이지를 "텍스트 없음 + 검토 필요"로 남기고 수집은 계속한다.
 */
import type { OcrEngine } from "../documents/ocr/ocr-engine";
import { renderOcrImage } from "../documents/ocr/page-image";
import { PdfRenderCache } from "../documents/parsers/pdf-parser";
import type { OcrSource } from "../documents/parsers/types";
import { errorMessage } from "../errors";
import type { ConfigService } from "./config-service";

/** OCR 대상 페이지 */
export interface OcrJob {
  pageNo: number;
  source: OcrSource;
}

/** 페이지별 OCR 결과 */
export interface OcrPageResult {
  pageNo: number;
  text: string;
  /** 0~100, OCR을 못 했으면 null */
  confidence: number | null;
  needsReview: boolean;
  /** 실패 사유 (성공이면 null) */
  error: string | null;
  /** [Phase 4] 기울기 보정 각도(도). 보정하지 않았으면 null */
  skewDeg: number | null;
}

export class OcrService {
  constructor(
    private readonly configService: ConfigService,
    private readonly engine: OcrEngine,
  ) {}

  /** OCR 사용 가능 여부. 불가하면 사유 */
  async unavailableReason(): Promise<string | null> {
    if (!this.configService.get().ocr.enabled) return "OCR이 꺼져 있습니다(ocr.enabled=false).";
    return this.engine.checkAvailable();
  }

  /**
   * 여러 페이지 OCR
   * @param onProgress 페이지 하나가 끝날 때마다 (완료 수, 전체 수)
   */
  async recognizePages(
    jobs: OcrJob[],
    signal: AbortSignal,
    onProgress: (done: number, total: number) => void,
  ): Promise<OcrPageResult[]> {
    if (jobs.length === 0) return [];
    const unavailable = await this.unavailableReason();
    if (unavailable) {
      // 엔진이 없으면 빈 텍스트로 두고 검토 대상으로 표시 (나중에 엔진 반입 후 재처리 가능)
      return jobs.map((job) => ({ pageNo: job.pageNo, text: "", confidence: null, needsReview: true, error: unavailable, skewDeg: null }));
    }

    const { workers, dpi, minConfidence, deskew, maxDeskewDeg } = this.configService.get().ocr;
    const results: OcrPageResult[] = [];
    let next = 0;
    let done = 0;
    // 이번 OCR 동안 PDF를 한 번만 열어 모든 페이지 렌더링에 공유한다(페이지마다 다시 파싱하지 않게).
    const pdfCache = new PdfRenderCache();

    // 작업자 workers개가 대기열에서 페이지를 하나씩 가져가 처리한다.
    const worker = async () => {
      while (next < jobs.length) {
        if (signal.aborted) throw signal.reason;
        const job = jobs[next]!;
        next += 1;
        try {
          // [Phase 4] 기울기 보정 포함 전처리
          const { image, skewDeg } = await renderOcrImage(job.source, dpi, { deskew, maxDeskewDeg }, pdfCache);
          const { text, confidence } = await this.engine.recognize(image, signal);
          results.push({
            pageNo: job.pageNo,
            text,
            confidence: Math.round(confidence * 10) / 10,
            needsReview: confidence < minConfidence || text.trim().length === 0,
            error: null,
            skewDeg: skewDeg === 0 ? null : skewDeg,
          });
        } catch (error) {
          if (signal.aborted) throw error;
          results.push({ pageNo: job.pageNo, text: "", confidence: null, needsReview: true, error: errorMessage(error), skewDeg: null });
        }
        done += 1;
        onProgress(done, jobs.length);
      }
    };

    // allSettled: 중단(abort)으로 한 작업자가 먼저 끝나도, 다른 작업자의 렌더링이 끝난 뒤에 PDF를 닫는다.
    const settled = await Promise.allSettled(Array.from({ length: Math.min(workers, jobs.length) }, () => worker()));
    await pdfCache.close();
    const failure = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
    if (failure) throw failure.reason;
    return results.sort((a, b) => a.pageNo - b.pageNo);
  }
}
