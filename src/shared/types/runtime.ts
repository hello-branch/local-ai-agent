/**
 * llama-server 런타임 상태 타입 (서버·클라이언트 공용)
 * =============================================================================
 * GET /api/runtime 응답과 화면 상단의 런타임 상태 표시에 사용한다.
 */

/**
 * 런타임 상태
 * - stopped  : 모델이 로드되지 않음
 * - starting : llama-server 프로세스를 띄우고 모델을 로드하는 중
 * - ready    : 추론 가능
 * - stopping : 종료 중
 * - error    : 시작 실패 또는 비정상 종료 (lastError 참고)
 */
export type RuntimeState = "stopped" | "starting" | "ready" | "stopping" | "error";

/** 하드웨어 감지 결과 (설계서 §4.4 HardwareProbe) */
export interface HardwareInfo {
  /** CPU 모델명 */
  cpuModel: string;
  /** 논리 코어(스레드) 수 */
  logicalCores: number;
  /** 물리 코어 수 (감지 실패 시 논리 코어의 절반으로 추정) */
  physicalCores: number;
  /** 전체 RAM (바이트) */
  totalRamBytes: number;
  /** 사용 가능한 RAM (바이트) */
  freeRamBytes: number;
  /** NVIDIA GPU 정보. 없으면 null */
  gpu: {
    name: string;
    /** 전체 VRAM (바이트) */
    totalVramBytes: number;
    /** 현재 사용 중인 VRAM (바이트) */
    usedVramBytes: number;
    /** NVIDIA 드라이버 버전 (예: "537.58"). 확인하지 못하면 없음 */
    driverVersion?: string;
  } | null;
}

/** 런타임 상태 조회 응답 */
export interface RuntimeStatus {
  state: RuntimeState;
  /** 앱이 llama-server를 직접 관리하는지(true) 외부 서버에 접속만 하는지(false) */
  managed: boolean;
  /** 로드된(또는 로드 중인) 모델 ID */
  modelId: string | null;
  /** 로드된 모델 이름 */
  modelName: string | null;
  /** 현재 모드 (fast/quality). 외부 서버 모드에서는 null */
  mode: "fast" | "quality" | null;
  /** 사용 중인 백엔드 */
  backend: "cpu" | "cuda" | null;
  /** 실제 적용된 GPU 레이어 수 */
  nGpuLayers: number | null;
  /** 슬롯당 컨텍스트 길이 */
  contextSize: number | null;
  /** 동시 추론 슬롯 수 */
  parallelSlots: number;
  /** llama-server 주소 */
  baseUrl: string;
  /** 마지막 오류 메시지 */
  lastError: string | null;
  /** llama-server 로그 마지막 몇 줄 (문제 진단용) */
  recentLogs: string[];
  /** 추론 대기열 상태 */
  queue: { running: number; waiting: number };
  /** 하드웨어 감지 결과 (감지 전이면 null) */
  hardware: HardwareInfo | null;
  /** [Phase 2] 임베딩 서버 상태 (임베딩 비활성이면 null) */
  embedding: EmbeddingStatus | null;
}

/** [Phase 2] 임베딩(문서 의미 검색) 서버 상태 */
export interface EmbeddingStatus {
  state: RuntimeState;
  managed: boolean;
  modelId: string;
  modelName: string | null;
  baseUrl: string;
  /** 벡터 차원 수 (첫 임베딩 후 확인) */
  dimensions: number | null;
  lastError: string | null;
}
