/**
 * TierService – 하드웨어 티어 판정·증설 감지·모델 추천 (설계서 §4.4, §4.5) – [Phase 3]
 * =============================================================================
 * 티어 (설계서 §4.4 표)
 *   T0 : GPU 없음
 *   T1 : VRAM 6GB 미만 또는 RAM 24GB 미만        ← 현재 PC (RAM 16GB, GTX 1650 4GB)
 *   T2 : VRAM 14GB 미만 또는 RAM 48GB 미만
 *   T3 : 그 이상
 *
 * 증설 감지 (설계서 §4.5)
 *   서버 시작 때 감지한 하드웨어를 지난 기록과 비교해 RAM·GPU·VRAM이 바뀌었으면
 *   "하드웨어 변경 감지" 알림을 남긴다. 관리자는 대시보드에서 새 티어의 추천 모델을 보고 확인(닫기)한다.
 *   슬롯 수·컨텍스트·GPU 레이어는 자동으로 바꾸지 않는다(관리자 확인 후 [모델 전환] 시 다시 계산).
 */
import type { HardwareInfo } from "@/shared/types/runtime";
import type { SettingsRepository } from "../repositories/settings-repository";
import type { ModelService } from "./model-service";

export type Tier = "T0" | "T1" | "T2" | "T3";

/** 티어별 추천 모델 (설계서 §4.2·§4.4) – id는 models.jsonc / 모델 관리의 ID 관례를 따른다. */
const RECOMMENDATIONS: Record<Tier, { role: string; id: string; name: string; sizeGb: number }[]> = {
  T0: [
    { role: "빠른 모드", id: "kanana-1.5-2.1b-instruct-q4km", name: "Kanana 1.5 2.1B", sizeGb: 1.4 },
    { role: "빠른 모드", id: "llama-3.2-3b-instruct-q4km", name: "Llama 3.2 3B", sizeGb: 2.0 },
    { role: "품질 모드", id: "gemma-3-4b-it-q4km", name: "Gemma 3 4B", sizeGb: 2.5 },
    { role: "품질 모드", id: "phi-4-mini-instruct-q4km", name: "Phi-4-mini", sizeGb: 2.5 },
  ],
  T1: [
    { role: "빠른 모드", id: "gemma-3-4b-it-q4km", name: "Gemma 3 4B (GPU 전체 적재)", sizeGb: 2.5 },
    { role: "품질 모드", id: "kanana-1.5-8b-instruct-q4km", name: "Kanana 1.5 8B", sizeGb: 4.9 },
    { role: "품질 모드", id: "llama-3.1-8b-instruct-q4km", name: "Llama 3.1 8B", sizeGb: 4.9 },
  ],
  T2: [
    { role: "빠른 모드", id: "llama-3.1-8b-instruct-q4km", name: "Llama 3.1 8B (GPU 전체 적재)", sizeGb: 4.9 },
    { role: "품질 모드", id: "gemma-3-12b-it-q4km", name: "Gemma 3 12B", sizeGb: 7.3 },
    { role: "품질 모드", id: "gpt-oss-20b-mxfp4", name: "gpt-oss-20b", sizeGb: 13 },
    { role: "자동완성", id: "codegemma-2b-q4km", name: "CodeGemma 2B", sizeGb: 1.6 },
  ],
  T3: [
    { role: "빠른 모드", id: "gemma-3-12b-it-q4km", name: "Gemma 3 12B", sizeGb: 7.3 },
    { role: "품질 모드", id: "gemma-3-27b-it-q4km", name: "Gemma 3 27B", sizeGb: 16.5 },
    { role: "품질 모드", id: "mistral-small-3.2-24b-q4km", name: "Mistral Small 3.2 24B", sizeGb: 14 },
    { role: "코드", id: "devstral-small-q4km", name: "Devstral Small", sizeGb: 14 },
  ],
};

const GB = 1024 ** 3;

/** 하드웨어 → 티어 */
export function tierOf(hardware: HardwareInfo): Tier {
  const ramGb = hardware.totalRamBytes / GB;
  const vramGb = (hardware.gpu?.totalVramBytes ?? 0) / GB;
  if (!hardware.gpu) return "T0";
  if (vramGb < 6 || ramGb < 24) return "T1";
  if (vramGb < 14 || ramGb < 48) return "T2";
  return "T3";
}

/** 비교용 하드웨어 요약 (반올림해 사소한 차이는 무시) */
export interface HardwareSnapshot {
  cpu: string;
  ramGb: number;
  gpu: string | null;
  vramGb: number | null;
  tier: Tier;
  recordedAt: string;
}

export interface HardwareNotice {
  previous: HardwareSnapshot;
  current: HardwareSnapshot;
  detectedAt: string;
  acknowledged: boolean;
}

export interface TierReport {
  tier: Tier;
  snapshot: HardwareSnapshot;
  recommendations: { role: string; id: string; name: string; sizeGb: number; registered: boolean }[];
  notice: HardwareNotice | null;
}

export function snapshotOf(hardware: HardwareInfo): HardwareSnapshot {
  return {
    cpu: hardware.cpuModel,
    ramGb: Math.round(hardware.totalRamBytes / GB),
    gpu: hardware.gpu?.name ?? null,
    vramGb: hardware.gpu ? Math.round(hardware.gpu.totalVramBytes / GB) : null,
    tier: tierOf(hardware),
    recordedAt: new Date().toISOString(),
  };
}

export class TierService {
  constructor(
    private readonly settings: SettingsRepository,
    private readonly modelService: ModelService,
  ) {}

  /**
   * 서버 시작 시 호출: 지난 기록과 비교해 바뀌었으면 알림을 남긴다.
   * @returns 변경이 감지되었는지
   */
  recordHardware(hardware: HardwareInfo): boolean {
    const current = snapshotOf(hardware);
    const previous = this.settings.get("hardware_snapshot") as HardwareSnapshot | null;
    this.settings.set("hardware_snapshot", current);
    const changed =
      previous !== null &&
      (previous.ramGb !== current.ramGb || previous.gpu !== current.gpu || previous.vramGb !== current.vramGb);
    if (changed) {
      const notice: HardwareNotice = { previous, current, detectedAt: current.recordedAt, acknowledged: false };
      this.settings.set("hardware_notice", notice);
    }
    return changed;
  }

  acknowledgeNotice(): void {
    const notice = this.settings.get("hardware_notice") as HardwareNotice | null;
    if (notice) this.settings.set("hardware_notice", { ...notice, acknowledged: true });
  }

  report(hardware: HardwareInfo): TierReport {
    const snapshot = snapshotOf(hardware);
    const registered = new Set(this.modelService.list().map((m) => m.id));
    const notice = this.settings.get("hardware_notice") as HardwareNotice | null;
    return {
      tier: snapshot.tier,
      snapshot,
      recommendations: RECOMMENDATIONS[snapshot.tier].map((r) => ({ ...r, registered: registered.has(r.id) })),
      notice: notice && !notice.acknowledged ? notice : null,
    };
  }
}
