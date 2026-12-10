/**
 * OcrCorrectionService – 저신뢰 OCR 페이지의 VLM 보정 (설계서 §7.4) – [Phase 4]
 * =============================================================================
 * Tesseract 신뢰도가 낮아 "검토 필요"로 표시된 페이지를, 이미지 입력이 가능한 모델(VLM)로 다시 읽는다.
 *
 *   주기(ocr.vlm.intervalSec)마다
 *     ① 켜져 있는지, 지금 모델이 이미지 입력을 받는지(mmproj), 대기열이 minIdleSec 이상 비었는지 확인
 *     ② 대상 페이지(검토 필요 + 아직 VLM 처리 안 함)를 maxPagesPerRound개까지 가져와 하나씩
 *        - 대기열 슬롯을 background 우선순위로 받는다(채팅이 오면 채팅이 먼저).
 *        - 페이지 이미지를 imageMaxPx로 줄여 JPEG(base64)로 보내고 "글자를 그대로 옮겨 적으라"고 요청
 *        - Tesseract 결과와 VLM 결과의 유사도(글자 2-gram Dice)를 계산
 *            ≥ autoAcceptSimilarity → 두 엔진이 대체로 일치 → VLM 결과 자동 채택, "검토 필요" 해제, 재색인
 *            <                       → 후보로만 저장. 검토 화면에서 사람이 "VLM 결과 사용"으로 고를 수 있다.
 *
 * - 모델을 새로 띄우지 않는다. 관리자가 시작해 둔 모델이 mmproj와 함께 실행 중일 때만 동작한다.
 * - VLM도 틀릴 수 있다(특히 숫자·고유명사). 그래서 두 결과가 다르면 자동 채택하지 않는다.
 * - 페이지마다 수십 초 이상 걸릴 수 있어 한 번에 몇 장씩만 처리한다.
 */
import { renderSourceImage } from "../documents/ocr/page-image";
import { errorMessage } from "../errors";
import { loadSharp } from "../native/native-module";
import type { LlmProvider } from "../providers/llm-provider";
import type { InferenceQueue } from "../queue/inference-queue";
import type { DocumentRepository, VlmCandidate, VlmCounts } from "../repositories/document-repository";
import type { ConfigService } from "./config-service";
import type { DocumentService } from "./document-service";

/** VLM 보정이 필요로 하는 런타임 기능 */
export interface VisionRuntime {
  supportsVision(): boolean;
}

/** 관리 화면 표시용 상태 */
export interface OcrCorrectionStatus {
  enabled: boolean;
  /** 지금 보정할 수 없는 이유 (가능하면 null) */
  unavailableReason: string | null;
  running: boolean;
  counts: VlmCounts;
  lastRunAt: string | null;
  lastError: string | null;
}

/** VLM에게 주는 지시 */
const VLM_PROMPT = [
  "이 문서 이미지에 있는 글자를 그대로 옮겨 적으세요.",
  "- 줄바꿈은 원문 줄 단위로 유지합니다.",
  "- 표는 칸을 | 로 구분해 한 행씩 적습니다.",
  "- 설명·요약·번역을 붙이지 말고 글자만 출력합니다.",
  "- 읽을 수 없는 부분은 [판독불가]로 적습니다.",
].join("\n");

/** 비교용 정규화: 한글 자모 합치기(NFC) + 공백·문장부호 제거 + 소문자 */
function normalizeForCompare(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

/**
 * 두 텍스트의 유사도 (글자 2-gram Dice 계수, 0~1)
 * 띄어쓰기·문장부호 차이는 무시한다. 둘 다 비어 있으면 0.
 */
export function textSimilarity(a: string, b: string): number {
  const x = normalizeForCompare(a);
  const y = normalizeForCompare(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const grams = (s: string) => {
    const map = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i += 1) {
      const g = s.slice(i, i + 2);
      map.set(g, (map.get(g) ?? 0) + 1);
    }
    return map;
  };
  const gx = grams(x);
  const gy = grams(y);
  let overlap = 0;
  for (const [g, count] of gx) overlap += Math.min(count, gy.get(g) ?? 0);
  const total = Math.max(1, x.length - 1) + Math.max(1, y.length - 1);
  return Math.round(((2 * overlap) / total) * 1000) / 1000;
}

/** VLM 응답 정리: 코드 블록 표시 제거, 앞뒤 공백 정리 */
export function cleanVlmText(text: string): string {
  return text
    .replace(/^```[a-z]*\s*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .trim();
}

export class OcrCorrectionService {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastRunAt: string | null = null;
  private lastError: string | null = null;
  /** 진행 중인 보정을 멈출 때 쓰는 신호 */
  private controller: AbortController | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly runtime: VisionRuntime,
    private readonly provider: LlmProvider,
    private readonly queue: InferenceQueue,
    private readonly repository: DocumentRepository,
    private readonly documentService: DocumentService,
  ) {}

  /** 주기 실행 시작 (서버 시작 시 1회). 꺼져 있어도 타이머는 돌며 매번 설정을 다시 읽는다. */
  start(): void {
    if (this.timer) return;
    const schedule = () => {
      const seconds = this.configService.get().ocr.vlm.intervalSec;
      this.timer = setTimeout(() => {
        void this.runOnce().finally(schedule);
      }, seconds * 1_000);
      // 타이머 때문에 프로세스가 종료되지 않는 일이 없도록
      this.timer.unref();
    };
    schedule();
  }

  /** 주기 실행 중지 + 진행 중인 보정 중단 */
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.controller?.abort();
  }

  /** 지금 보정할 수 없는 이유 */
  unavailableReason(): string | null {
    const { vlm } = this.configService.get().ocr;
    if (!vlm.enabled) return "VLM 보정이 꺼져 있습니다(ocr.vlm.enabled=false).";
    if (!this.runtime.supportsVision()) {
      return "실행 중인 모델이 이미지 입력을 지원하지 않습니다. mmprojFile이 등록된 모델(예: Gemma 3 4B)을 시작하세요.";
    }
    return null;
  }

  getStatus(): OcrCorrectionStatus {
    return {
      enabled: this.configService.get().ocr.vlm.enabled,
      unavailableReason: this.unavailableReason(),
      running: this.running,
      counts: this.repository.countVlm(),
      lastRunAt: this.lastRunAt,
      lastError: this.lastError,
    };
  }

  /**
   * 한 회차 실행. 처리한 페이지 수를 돌려준다.
   * @param force true면 유휴 시간 조건을 무시한다(관리 화면의 [지금 실행]).
   */
  async runOnce(force = false): Promise<number> {
    if (this.running) return 0;
    if (this.unavailableReason()) return 0;
    const { vlm } = this.configService.get().ocr;
    if (!force && this.queue.idleMs() < vlm.minIdleSec * 1_000) return 0;

    const candidates = this.repository.listVlmCandidates(vlm.maxPagesPerRound);
    if (candidates.length === 0) return 0;

    this.running = true;
    this.controller = new AbortController();
    this.lastRunAt = new Date().toISOString();
    // 페이지별 실패는 correctPage가 lastError에 남긴다.
    this.lastError = null;
    let processed = 0;
    try {
      for (const candidate of candidates) {
        if (this.controller.signal.aborted) break;
        // 다음 페이지 전에 채팅이 들어와 있으면 이번 회차를 끝낸다(채팅 우선).
        if (!force && processed > 0 && this.queue.idleMs() === 0) break;
        await this.correctPage(candidate, this.controller.signal);
        processed += 1;
      }
    } catch (error) {
      this.lastError = errorMessage(error);
      console.error("[ocr-vlm] 보정 실패:", error);
    } finally {
      this.running = false;
      this.controller = null;
    }
    return processed;
  }

  /** 페이지 1장 보정 */
  private async correctPage(candidate: VlmCandidate, signal: AbortSignal): Promise<void> {
    const config = this.configService.get();
    const { vlm } = config.ocr;
    const source = this.documentService.ocrSourceFor(candidate.documentId, candidate.pageNo);
    if (!source) {
      this.documentService.applyVlmResult(candidate.documentId, candidate.pageNo, { status: "failed", text: null, similarity: null });
      return;
    }

    // 백그라운드 우선순위로 슬롯을 받는다. 오래 기다려야 하면(채팅이 몰림) 다음 회차로 미룬다.
    const ticket = await this.queue.acquire(signal, 30_000, undefined, { userId: "system:ocr-vlm", priority: "background" });
    try {
      const original = await renderSourceImage(source, 200);
      const sharp = await loadSharp();
      const jpeg = await sharp(original)
        .flatten({ background: "#ffffff" })
        .resize({ width: vlm.imageMaxPx, height: vlm.imageMaxPx, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toBuffer();

      const response = await this.provider.forwardChatCompletion(
        {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: VLM_PROMPT },
                { type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpeg.toString("base64")}` } },
              ],
            },
          ],
          max_tokens: vlm.maxTokens,
          temperature: 0,
          stream: false,
          id_slot: ticket.slotId,
        },
        AbortSignal.any([signal, AbortSignal.timeout(vlm.pageTimeoutSec * 1_000)]),
      );
      if (!response.ok) throw new Error(`llama-server 오류(HTTP ${response.status}): ${(await response.text()).slice(0, 300)}`);
      const body = (await response.json()) as { choices?: { message?: { content?: string | null } }[] };
      const text = cleanVlmText(body.choices?.[0]?.message?.content ?? "");
      if (!text) throw new Error("VLM 응답이 비어 있습니다.");

      const similarity = textSimilarity(candidate.text, text);
      const status = similarity >= vlm.autoAcceptSimilarity ? "accepted" : "done";
      // VLM이 읽는 동안 사람이 페이지를 고쳤거나 다시 OCR했으면 결과를 버린다(사람의 수정이 우선).
      const applied = this.documentService.applyVlmResult(
        candidate.documentId,
        candidate.pageNo,
        { status, text, similarity },
        candidate.text,
      );
      if (!applied) {
        console.info(`[ocr-vlm] ${candidate.documentId} ${candidate.pageNo}쪽: 보정 중 페이지가 바뀌어 결과를 반영하지 않았습니다.`);
      }
    } catch (error) {
      if (signal.aborted) throw error;
      // 이 페이지만 실패로 표시하고 다음 페이지로 넘어간다(같은 페이지에서 계속 실패하지 않게).
      console.warn(`[ocr-vlm] ${candidate.documentId} ${candidate.pageNo}쪽 실패:`, errorMessage(error));
      // 실패 표시도 페이지가 그대로일 때만 남긴다(사람이 고친 페이지에 실패 기록을 덮지 않음).
      this.documentService.applyVlmResult(
        candidate.documentId,
        candidate.pageNo,
        { status: "failed", text: null, similarity: null },
        candidate.text,
      );
      this.lastError = errorMessage(error);
    } finally {
      ticket.release();
    }
  }
}
