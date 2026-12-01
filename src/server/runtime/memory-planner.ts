/**
 * 메모리 계획 – GPU 레이어 수 자동 계산과 RAM 가드 (설계서 §4.4)
 * =============================================================================
 * GTX 1650(VRAM 4GB)처럼 모델 전체가 GPU에 들어가지 않는 환경에서는
 * 일부 레이어만 GPU에 올리고(부분 오프로딩) 나머지는 CPU RAM에서 처리한다.
 * 올릴 수 있는 레이어 수를 VRAM 크기·모델 크기·KV 캐시 크기로 계산한다.
 *
 *   가용 VRAM  = 전체 VRAM − 이미 사용 중인 VRAM − CUDA 오버헤드(~400MB) − KV 캐시 − 여유(10%)
 *   레이어 크기 = 모델 파일 크기 ÷ 레이어 수
 *   GPU 레이어 = floor(가용 VRAM ÷ 레이어 크기)
 *
 * KV 캐시는 "GPU에 올린 레이어 비율"만큼 VRAM을 쓰지만, 계산을 단순하고 안전하게 하기 위해
 * 전체 KV 캐시를 VRAM에서 뺀다(보수적 계산). 로드에 실패하면 RuntimeService가 레이어를 줄여 재시도한다.
 *
 * ※ 모든 수치는 추정치다. 실제 사용량은 llama.cpp 버전·드라이버에 따라 달라진다.
 */
import type { ModelEntry } from "@/shared/schemas/model";
import type { HardwareInfo } from "@/shared/types/runtime";

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** CUDA 컨텍스트·연산 버퍼 등 기본 VRAM 사용량 추정치 */
const CUDA_OVERHEAD_BYTES = 400 * MB;
/** OS·브라우저·Node 앱이 쓰는 RAM 여유분 (설계서 §4.4 RAM 가드) */
const OS_RESERVED_RAM_BYTES = 4 * GB;

/**
 * 토큰 1개당 KV 캐시 크기(바이트).
 * models.jsonc에 값이 있으면 그 값을, 없으면 파라미터 수로 대략 추정한다.
 * (Llama 3.1 8B: 32층 × 8 KV헤드 × 128차원 × 2(K,V) × 2바이트 = 131,072바이트)
 */
export function kvBytesPerToken(model: ModelEntry, cacheType: "f16" | "q8_0"): number {
  const f16 = model.kvCacheBytesPerTokenF16 ?? Math.round(model.paramsB * 16_384);
  // q8_0은 f16의 약 53% (8.5비트/16비트)
  return cacheType === "q8_0" ? Math.round(f16 * 0.53) : f16;
}

/** 전체 KV 캐시 크기 = 토큰당 크기 × 슬롯당 컨텍스트 × 슬롯 수 */
export function kvCacheBytes(
  model: ModelEntry,
  cacheType: "f16" | "q8_0",
  contextPerSlot: number,
  slots: number,
): number {
  return kvBytesPerToken(model, cacheType) * contextPerSlot * slots;
}

/** GPU 레이어 수 계산 결과 */
export interface GpuLayerPlan {
  nGpuLayers: number;
  /** 계산 근거 설명 (로그·화면 표시용) */
  reason: string;
}

/** GPU 레이어 수 자동 계산 */
export function planGpuLayers(params: {
  model: ModelEntry;
  modelFileBytes: number;
  gpu: NonNullable<HardwareInfo["gpu"]>;
  cacheType: "f16" | "q8_0";
  contextPerSlot: number;
  slots: number;
}): GpuLayerPlan {
  const { model, modelFileBytes, gpu, cacheType, contextPerSlot, slots } = params;
  const kvBytes = kvCacheBytes(model, cacheType, contextPerSlot, slots);
  const freeVram = gpu.totalVramBytes - gpu.usedVramBytes;
  const usable = (freeVram - CUDA_OVERHEAD_BYTES - kvBytes) * 0.9;
  const bytesPerLayer = modelFileBytes / model.layerCount;

  if (usable <= 0) {
    return { nGpuLayers: 0, reason: "VRAM 여유가 부족해 CPU만 사용합니다." };
  }
  // 출력층 등 레이어 외 가중치가 있으므로 layerCount + 1을 "전체 적재"로 본다.
  const layers = Math.min(model.layerCount + 1, Math.floor(usable / bytesPerLayer));
  const full = layers > model.layerCount;
  return {
    nGpuLayers: full ? 999 : layers,
    reason: full
      ? `모델 전체를 GPU에 올립니다 (가용 VRAM ${(usable / GB).toFixed(1)}GB).`
      : `${model.layerCount}개 레이어 중 ${layers}개를 GPU에 올립니다 (가용 VRAM ${(usable / GB).toFixed(1)}GB, 레이어당 ${(bytesPerLayer / MB).toFixed(0)}MB).`,
  };
}

/**
 * RAM 가드: CPU 쪽에 남는 모델 가중치 + KV 캐시 + OS 여유분이 전체 RAM을 넘는지 확인한다.
 * 넘으면 로드하지 말고 더 작은 모델·양자화를 쓰도록 안내한다.
 */
export function checkRamBudget(params: {
  modelFileBytes: number;
  gpuLayers: number;
  layerCount: number;
  kvBytes: number;
  totalRamBytes: number;
}): { ok: boolean; requiredBytes: number; message: string } {
  const { modelFileBytes, gpuLayers, layerCount, kvBytes, totalRamBytes } = params;
  const gpuRatio = Math.min(1, gpuLayers / layerCount);
  const cpuModelBytes = modelFileBytes * (1 - gpuRatio);
  const requiredBytes = cpuModelBytes + kvBytes + OS_RESERVED_RAM_BYTES;
  const ok = requiredBytes <= totalRamBytes;
  return {
    ok,
    requiredBytes,
    message: ok
      ? `예상 RAM 사용량 ${(requiredBytes / GB).toFixed(1)}GB / 전체 ${(totalRamBytes / GB).toFixed(1)}GB`
      : `RAM이 부족합니다: 예상 ${(requiredBytes / GB).toFixed(1)}GB > 전체 ${(totalRamBytes / GB).toFixed(1)}GB. 더 작은 모델이나 양자화를 사용하세요.`,
  };
}
