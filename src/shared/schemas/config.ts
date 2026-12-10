/**
 * 환경설정 스키마 (서버·클라이언트 공용)
 * =============================================================================
 * config/agent.config.jsonc 파일의 구조와 기본값, 허용 범위를 Zod로 정의한다.
 *
 * - 서버: ConfigRepository가 파일을 읽어 이 스키마로 검증한다.
 *         값이 범위를 벗어나면 서버 시작 시 어떤 키가 잘못됐는지 알려 준다.
 * - 클라이언트: 실행 제한 폼(React Hook Form)이 같은 범위 규칙을 재사용한다.
 *
 * 설계서 §9 참고. Phase 1에서는 단일 사용자 모드만 구현되어 있으며,
 * 다중 사용자·RAG·OCR·쉘 정책 관련 항목은 이후 단계에서 추가한다.
 *
 * [Zod v4 참고]
 * 하위 객체 전체가 생략되었을 때도 내부 필드의 기본값이 채워지도록
 * `.prefault({})`를 사용한다. (`.default({})`는 내부 기본값을 적용하지 않음)
 */
import { z } from "zod";
import { shellPolicySchema } from "./shell";

// -----------------------------------------------------------------------------
// 실행 상한 (Guardrail) – 설계서 §9.2
// -----------------------------------------------------------------------------

/**
 * Agent 실행 1건에 적용되는 상한값.
 * 설정 파일의 값은 "정책 최대치" 역할도 겸한다.
 * 채팅 요청에서 더 작은 값으로 덮어쓸 수는 있지만 더 크게 올릴 수는 없다(clamp).
 */
export const agentLimitsSchema = z.object({
  /** Agent 루프 최대 반복 횟수 (LLM 호출 → Tool 실행 = 1회) */
  maxIterations: z.number().int().min(1).max(50).default(10),
  /** LLM 응답 1회에 포함될 수 있는 Tool 호출 수. 초과분은 실행하지 않는다. */
  maxToolCallsPerIteration: z.number().int().min(1).max(10).default(3),
  /** 실행 전체에서 허용하는 Tool 호출 수 */
  maxTotalToolCalls: z.number().int().min(1).max(200).default(20),
  /** 실행 전체에서 모델이 생성할 수 있는 토큰 수 (출력 토큰 합계) */
  maxGeneratedTokens: z.number().int().min(500).max(100_000).default(8_000),
  /** 실행 전체 누적 토큰 (매 LLM 호출의 입력+출력 합계) */
  maxTotalTokens: z.number().int().min(1_000).max(1_000_000).default(64_000),
  /** 실행 전체 제한 시간(초). 대기열 대기 시간은 포함하지 않는다. */
  maxWallTimeSec: z.number().int().min(10).max(3_600).default(600),
  /**
   * 상한 도달 시 바로 끊지 않고, Tool 없이 LLM을 1회 더 호출해
   * "지금까지의 결과 요약"을 만들지 여부
   */
  gracefulStop: z.boolean().default(true),
  /** gracefulStop 요약 응답의 최대 토큰 수 */
  gracefulStopMaxTokens: z.number().int().min(64).max(2_048).default(512),
  /** gracefulStop 요약 호출에 주는 추가 시간(초). 시간 초과로 멈춘 경우에도 요약할 여유 */
  gracefulStopTimeoutSec: z.number().int().min(5).max(300).default(60),
  /** Tool 인자 검증 실패 시 모델에게 다시 시도하게 하는 최대 연속 횟수 */
  maxInvalidToolCallRetries: z.number().int().min(0).max(5).default(2),
  /** 같은 Tool을 같은 인자로 연속 호출하면 경고를 주는 기준 횟수 (한 번 더 반복하면 종료) */
  loopDetectThreshold: z.number().int().min(2).max(10).default(3),
});
export type AgentLimits = z.infer<typeof agentLimitsSchema>;

// -----------------------------------------------------------------------------
// LLM 호출 설정
// -----------------------------------------------------------------------------

/** 빠른 모드 / 품질 모드 (설계서 §4.4) */
export const llmModeSchema = z.enum(["fast", "quality"]);
export type LlmMode = z.infer<typeof llmModeSchema>;

export const llmSchema = z.object({
  /** 서버 시작 시(또는 시작 버튼) 로드할 기본 모드 */
  defaultMode: llmModeSchema.default("quality"),
  /** 빠른 모드에 쓸 모델 ID (config/models.jsonc의 id) */
  fastModelId: z.string().min(1).default("gemma-3-4b-it-q4km"),
  /** 품질 모드에 쓸 모델 ID */
  qualityModelId: z.string().min(1).default("llama-3.1-8b-instruct-q4km"),
  /** 슬롯당 컨텍스트 길이(토큰). 모델 최대값과 메모리 예산을 넘지 않게 설정 */
  contextSize: z.number().int().min(2_048).max(131_072).default(8_192),
  /** LLM 응답 1회의 최대 생성 토큰. 한국어는 토큰 소모가 커서 1536을 기본으로 한다. */
  maxTokensPerResponse: z.number().int().min(64).max(8_192).default(1_536),
  /** 생성 온도. Agent 작업(Tool 선택)은 낮을수록 안정적이다. */
  temperature: z.number().min(0).max(2).default(0.2),
  /** LLM 호출 1회의 타임아웃(초). CPU 환경의 긴 프롬프트 처리 시간을 고려한다. */
  requestTimeoutSec: z.number().int().min(10).max(600).default(180),
  /**
   * 프롬프트가 contextSize × 이 비율을 넘으면 오래된 Tool 결과부터 줄인다.
   * 나머지 공간은 응답 생성에 쓴다.
   */
  contextSafetyRatio: z.number().min(0.5).max(0.95).default(0.8),
});
export type LlmConfig = z.infer<typeof llmSchema>;

// -----------------------------------------------------------------------------
// 추론 대기열
// -----------------------------------------------------------------------------

export const queueSchema = z.object({
  /**
   * 동시에 추론할 수 있는 요청 수 = llama-server의 --parallel 값.
   * "auto"면 단일 사용자 모드에서 1을 쓴다.
   */
  parallelSlots: z.union([z.literal("auto"), z.number().int().min(1).max(8)]).default("auto"),
  /** 대기열에서 기다리는 최대 시간(초). 넘으면 요청을 실패 처리한다. */
  maxWaitSec: z.number().int().min(1).max(1_800).default(300),
});

// -----------------------------------------------------------------------------
// Tool 공통 설정
// -----------------------------------------------------------------------------

export const toolsSchema = z.object({
  /** Tool 1회 실행 제한 시간(초) */
  timeoutSec: z.number().int().min(1).max(600).default(30),
  /** Tool 결과를 모델에 넘길 때 최대 글자 수. 넘으면 잘라내고 안내 문구를 붙인다. */
  maxOutputChars: z.number().int().min(500).max(100_000).default(8_000),
  /** Tool별 사용 여부. 없는 Tool은 기본적으로 사용(true)으로 본다. */
  enabled: z.record(z.string(), z.boolean()).default({}),
  /** read_file로 읽을 수 있는 최대 파일 크기(바이트) */
  maxReadFileBytes: z.number().int().min(1_024).max(50 * 1024 * 1024).default(1024 * 1024),
  /** search_code 결과 최대 개수 */
  searchMaxResults: z.number().int().min(1).max(500).default(50),
  /** search_code가 훑는 최대 파일 수 (큰 폴더에서 응답 지연 방지) */
  searchMaxFiles: z.number().int().min(10).max(100_000).default(5_000),
  /** 파일 목록·검색에서 건너뛸 폴더 이름 */
  ignoreDirs: z
    .array(z.string())
    .default(["node_modules", ".git", ".next", "dist", "build", "__pycache__", ".venv"]),
});

// -----------------------------------------------------------------------------
// 데이터 처리 (DuckDB)
// -----------------------------------------------------------------------------

export const dataSchema = z.object({
  /** describe_data / query_data가 불러올 수 있는 파일 최대 크기(MB) */
  maxFileSizeMb: z.number().int().min(1).max(10_000).default(200),
  /** query_data 결과로 모델에 넘기는 최대 행 수 */
  maxRows: z.number().int().min(1).max(5_000).default(200),
  /** DuckDB가 쓰는 CPU 스레드 수. LLM 추론과 CPU를 나눠 쓰므로 작게 잡는다. */
  threads: z.number().int().min(1).max(32).default(2),
  /** DuckDB 메모리 상한 (예: "1GB") */
  memoryLimit: z.string().default("1GB"),
  /**
   * DuckDB 확장(xlsx 읽기용 excel 등)을 둔 폴더.
   * 폐쇄망에서는 인터넷 자동 설치가 불가하므로, 외부망에서 받은 확장 파일을 이 폴더에 반입한다.
   */
  extensionDir: z.string().default("bin/duckdb-extensions"),
});

// -----------------------------------------------------------------------------
// OpenAI 호환 게이트웨이 (IDE 연동) – 설계서 §11
// -----------------------------------------------------------------------------

export const gatewaySchema = z.object({
  /** /v1/* 엔드포인트 사용 여부 */
  enabled: z.boolean().default(true),
  /**
   * API 키 필수 여부. 단일 사용자 모드(127.0.0.1 바인딩)에서는 false로 둘 수 있다.
   * true면 apiKeySha256 목록에 있는 키만 허용한다.
   */
  requireApiKey: z.boolean().default(false),
  /** 허용 API 키의 SHA-256 해시 목록. `npm run gen:apikey`로 생성한다. 원문 키는 저장하지 않는다. */
  apiKeySha256: z.array(z.string().regex(/^[a-f0-9]{64}$/)).default([]),
  /** API 키(또는 IP)별 분당 요청 수 상한 (코드 자동완성은 completion.maxRequestsPerMinute로 따로 센다) */
  maxRequestsPerMinute: z.number().int().min(1).max(600).default(30),
  /** 요청 1건의 입력 토큰 추정치 상한. 넘으면 400 오류로 거부한다. */
  maxPromptTokens: z.number().int().min(1_000).max(128_000).default(12_000),
  /** [Phase 3] 사용자가 발급하는 API 키의 기본 만료 기간(일) */
  apiKeyDefaultExpiryDays: z.number().int().min(1).max(3_650).default(90),
  /** [Phase 3] 일반 사용자(user)가 API 키에 넣을 수 있는 권한 범위 (관리자는 제한 없음) */
  userAllowedScopes: z
    .array(z.enum(["models:chat", "agent:docs", "agent:data", "mcp:read", "models:completion"]))
    .default(["models:chat", "agent:docs", "agent:data", "mcp:read", "models:completion"]),
});

// -----------------------------------------------------------------------------
// [Phase 4] 컨텍스트 요약 압축 – 설계서 §5.3
// -----------------------------------------------------------------------------

export const contextSchema = z.object({
  /**
   * 요약 압축 사용 여부.
   * 끄면 Phase 2 방식(오래된 Tool 결과를 "[생략]"으로 바꾸고 오래된 대화를 제거)만 쓴다.
   */
  compression: z.boolean().default(true),
  /** 프롬프트 추정 토큰이 (컨텍스트 크기 × 이 비율)을 넘으면 요약한다. */
  triggerRatio: z.number().min(0.4).max(0.9).default(0.7),
  /** 요약 응답 최대 토큰 */
  summaryMaxTokens: z.number().int().min(128).max(2_048).default(600),
  /** 요약하지 않고 원문을 유지할 최근 Tool 결과 수 */
  keepRecentToolResults: z.number().int().min(0).max(10).default(2),
  /** 요약하지 않고 원문을 유지할 최근 대화 턴 수 (질문+답변 = 1턴) */
  keepRecentTurns: z.number().int().min(0).max(10).default(1),
  /** 요약해서 줄일 수 있는 양이 이보다 적으면(토큰) 요약하지 않는다. (요약 호출 비용이 더 큼) */
  minSavingsTokens: z.number().int().min(50).max(10_000).default(400),
  /** 요약 입력에 넣는 Tool 결과 1건의 최대 글자 수 */
  maxCharsPerResult: z.number().int().min(200).max(20_000).default(2_000),
});

// -----------------------------------------------------------------------------
// [Phase 4] IDE 코드 자동완성(FIM) – 설계서 §4, §11.4
// -----------------------------------------------------------------------------

export const completionSchema = z.object({
  /** 사용 여부. T1(GTX 1650)은 기본 꺼짐, T2 이상에서 켜는 것을 권장한다. */
  enabled: z.boolean().default(false),
  /** 자동완성 모델 ID (models.jsonc의 kind: "completion" 항목) */
  modelId: z.string().min(1).default("codegemma-2b-q4km"),
  /** true: 앱이 자동완성용 llama-server를 직접 실행 / false: externalBaseUrl에 접속만 */
  manageProcess: z.boolean().default(true),
  port: z.number().int().min(1_024).max(65_535).default(8_083),
  externalBaseUrl: z.string().url().default("http://127.0.0.1:8083"),
  /**
   * manageProcess=false일 때 외부 자동완성 서버에 보낼 API 키 (Authorization: Bearer).
   * 외부 llama-server의 --api-key 값과 같아야 한다. 생략하면 인증 없이 호출한다.
   */
  externalApiKey: z.string().min(1).max(512).optional(),
  /** GPU 레이어 수 (0 = CPU만). T1에서 GPU에 올리면 채팅 모델의 -ngl이 줄어든다. */
  gpuLayers: z.number().int().min(0).max(999).default(0),
  /** 추론 스레드 수 */
  threads: z.number().int().min(1).max(64).default(4),
  /** 컨텍스트 크기 (앞·뒤 코드가 이 안에 들어가도록 잘린다) */
  contextSize: z.number().int().min(512).max(16_384).default(2_048),
  /** 생성 최대 토큰 (자동완성은 짧을수록 빠르다) */
  maxTokens: z.number().int().min(8).max(512).default(64),
  /** 대기열에서 이 시간(ms)을 넘기면 즉시 빈 결과를 돌려준다. 늦은 자동완성은 쓸모가 없다. */
  maxQueueWaitMs: z.number().int().min(50).max(5_000).default(500),
  /** 요청 1건 제한 시간(ms) */
  requestTimeoutMs: z.number().int().min(500).max(60_000).default(8_000),
  /**
   * 동시 처리 수 (자동완성 서버의 --parallel).
   * 실행 중인 서버에는 바로 적용되지 않는다. 바꾼 뒤 자동완성 서버를 다시 시작해야 한다.
   */
  slots: z.number().int().min(1).max(4).default(1),
  /**
   * /v1/completions의 API 키(또는 IP)별 분당 요청 수 상한.
   * 탭 자동완성은 글자를 입력할 때마다 요청하므로 gateway.maxRequestsPerMinute(채팅·IDE Agent·MCP)와 따로 센다.
   */
  maxRequestsPerMinute: z.number().int().min(1).max(3_000).default(300),
});

// -----------------------------------------------------------------------------
// [Phase 4] 플러그인 Tool – 설계서 §14 tools/plugins
// -----------------------------------------------------------------------------

export const pluginsSchema = z.object({
  /** 플러그인 기능 사용 여부 */
  enabled: z.boolean().default(true),
  /** 플러그인 폴더 (하위 폴더마다 plugin.json 1개) */
  dir: z.string().default("plugins"),
  /**
   * http 형식 플러그인이 호출할 수 있는 호스트 목록 (예: "10.0.0.5:8080", "intranet.local").
   * 비어 있으면 http 플러그인은 모두 차단된다. 폐쇄망 밖 주소를 넣지 마세요.
   */
  allowedHosts: z.array(z.string().min(1)).default([]),
  /** 플러그인 Tool 기본 제한 시간(초) */
  timeoutSec: z.number().int().min(1).max(600).default(30),
  /** 플러그인 출력 최대 바이트 (넘으면 자름) */
  maxOutputBytes: z.number().int().min(1_024).max(4_000_000).default(200_000),
});

// -----------------------------------------------------------------------------
// [Phase 4] 품질 평가 자동화 – 설계서 §12
// -----------------------------------------------------------------------------

export const evalSchema = z.object({
  /** 평가 세트 폴더 (tool-ko.jsonl, rag-ko.jsonl, data-ko.jsonl, fixtures/) */
  dir: z.string().default("eval"),
  /** 문항 1건 실행 제한 시간(초) */
  caseTimeoutSec: z.number().int().min(10).max(1_800).default(180),
  /** 평가 실행의 반복 횟수 상한 (문항당) */
  maxIterations: z.number().int().min(1).max(20).default(6),
});

// -----------------------------------------------------------------------------
// [Phase 3] 사용자·세션 – 설계서 §3, §6
// -----------------------------------------------------------------------------

export const usersSchema = z.object({
  /** 사용자별 일일 토큰 한도 기본값 (웹+IDE 합산, 0 = 무제한). 사용자마다 따로 정할 수 있다. */
  defaultDailyTokenQuota: z.number().int().min(0).max(100_000_000).default(0),
  /** 로그인 세션 최대 유지 시간(시간) */
  sessionHours: z.number().int().min(1).max(72).default(8),
  /** 아무 요청이 없을 때 세션이 끊기는 시간(분) */
  idleMinutes: z.number().int().min(5).max(1_440).default(60),
  /** 사용자 1명이 동시에 실행할 수 있는 Agent 실행 수 (다중 사용자 모드) */
  maxConcurrentRunsPerUser: z.number().int().min(1).max(5).default(1),
  /** 로그인 연속 실패 허용 횟수 (넘으면 잠금) */
  maxLoginAttempts: z.number().int().min(3).max(20).default(5),
  /** 로그인 잠금 시간(분) */
  lockMinutes: z.number().int().min(1).max(1_440).default(10),
  /**
   * 접속 IP 1개당 로그인 실패 허용 횟수 (loginIpWindowMin 동안).
   * 여러 계정을 돌아가며 추측하는 공격은 계정 잠금만으로 막히지 않으므로 IP 단위로도 센다.
   */
  loginIpMaxFailures: z.number().int().min(3).max(1_000).default(10),
  /** IP별 로그인 실패를 세는 시간 창(분). 넘으면 오래된 실패부터 잊는다. */
  loginIpWindowMin: z.number().int().min(1).max(1_440).default(10),
});

// -----------------------------------------------------------------------------
// [Phase 3] 네트워크 – 설계서 §3, §6.2 (HTTP 운영 보완책)
// -----------------------------------------------------------------------------

export const networkSchema = z.object({
  /**
   * 웹 서버 바인딩 주소
   *  - auto      : 단일 사용자 모드 127.0.0.1(이 PC만), 다중 사용자 모드 0.0.0.0(사내망)
   *  - 127.0.0.1 / 0.0.0.0 : 직접 지정
   */
  bindHost: z.enum(["auto", "127.0.0.1", "0.0.0.0"]).default("auto"),
  /**
   * 접속 허용 IP. IPv4 주소, IPv4 CIDR(예: 192.168.10.0/24), IPv6 주소.
   * 이 PC(루프백 + 자신의 네트워크 주소)는 항상 허용되고, 관리 → 접속 허용에서 등록한 PC(DB)도 함께 허용된다.
   * Windows 방화벽 규칙(scripts/setup-firewall.ps1)과 함께 이중으로 막는다.
   */
  allowedIps: z.array(z.string().min(1)).default([]),
});

// -----------------------------------------------------------------------------
// llama-server 런타임
// -----------------------------------------------------------------------------

export const runtimeSchema = z.object({
  /**
   * true: 앱이 llama-server를 자식 프로세스로 직접 실행·종료한다.
   * false: 이미 떠 있는 llama-server(externalBaseUrl)에 접속만 한다. (개발·테스트용)
   */
  manageProcess: z.boolean().default(true),
  /** manageProcess=false일 때 접속할 llama-server 주소 */
  externalBaseUrl: z.string().url().default("http://127.0.0.1:8081"),
  /**
   * manageProcess=false일 때 외부 llama-server에 보낼 API 키 (Authorization: Bearer).
   * 외부 서버의 --api-key 값과 같아야 한다. 생략하면 인증 없이 호출한다.
   * (manageProcess=true면 앱이 실행마다 무작위 키를 만들어 쓰므로 이 값은 무시된다.)
   */
  externalApiKey: z.string().min(1).max(512).optional(),
  /** llama-server 바인딩 주소. 보안을 위해 항상 127.0.0.1을 권장한다. */
  host: z.string().default("127.0.0.1"),
  /** llama-server 포트 */
  port: z.number().int().min(1).max(65_535).default(8081),
  /** 추론 백엔드. auto면 NVIDIA GPU가 감지될 때 cuda, 아니면 cpu */
  backend: z.enum(["auto", "cpu", "cuda"]).default("auto"),
  /** CPU(AVX2) 빌드 llama.cpp 폴더 (llama-server.exe 위치) */
  cpuBinDir: z.string().default("bin/llama-cpu-avx2"),
  /** CUDA 빌드 llama.cpp 폴더 */
  cudaBinDir: z.string().default("bin/llama-cuda12"),
  /** GPU에 올릴 레이어 수. auto면 VRAM과 모델 크기로 계산한다(설계서 §4.4). */
  nGpuLayers: z.union([z.literal("auto"), z.number().int().min(0).max(999)]).default("auto"),
  /** 추론 스레드 수. 생략하면 물리 코어 수를 쓴다. */
  threads: z.number().int().min(1).max(64).optional(),
  /** KV 캐시 양자화. q8_0은 메모리를 절반으로 줄인다(flash-attn 필요). */
  kvCacheType: z.enum(["f16", "q8_0"]).default("q8_0"),
  /**
   * Flash Attention 옵션(--flash-attn). 최신 llama.cpp는 on/off/auto 값을 받는다.
   * KV 캐시를 q8_0으로 양자화하려면 on이어야 한다.
   */
  flashAttn: z.enum(["on", "off", "auto"]).default("on"),
  /** 모델 고유 chat template으로 Tool 호출을 처리하는 --jinja 옵션 */
  jinja: z.boolean().default(true),
  /** 프롬프트 KV 캐시 재사용 최소 청크(--cache-reuse). CPU 환경의 prefill 시간을 줄인다. */
  cacheReuse: z.number().int().min(0).max(4_096).default(256),
  /** 모델 로드 완료(/health 200)까지 기다리는 최대 시간(초) */
  loadTimeoutSec: z.number().int().min(10).max(1_800).default(240),
  /** GPU 메모리 부족으로 로드 실패 시 레이어를 줄여 다시 시도하는 최대 횟수 */
  maxLoadRetries: z.number().int().min(0).max(10).default(4),
  /** 앱 서버 시작과 동시에 기본 모델을 로드할지 여부 */
  autoStart: z.boolean().default(false),
  /** llama-server에 그대로 덧붙일 추가 인자 (예: ["--mlock"]) */
  extraArgs: z.array(z.string()).default([]),
});

// -----------------------------------------------------------------------------
// 모델 등록 정책 – 설계서 §4.1
// -----------------------------------------------------------------------------

export const modelPolicySchema = z.object({
  /**
   * 금지 키워드. 모델 ID·이름·개발사·베이스 모델·파일명을 단어 단위로 나눈 뒤
   * 이 키워드로 "시작하는" 단어가 있으면 차단한다. (예: "qwen" → "qwen2.5"도 차단)
   */
  deniedKeywords: z
    .array(z.string().min(1))
    .default([
      "qwen", "deepseek", "glm", "chatglm", "internlm", "yi", "baichuan", "minicpm",
      "kimi", "moonshot", "minimax", "hunyuan", "ernie", "bge", "kure", "a.x",
      "alibaba", "zhipu", "baai", "openbmb", "tencent", "baidu",
    ]),
  /** 금지 개발사 국가 코드 (ISO 3166-1 alpha-2) */
  deniedVendorCountries: z.array(z.string().length(2)).default(["CN"]),
  /** 허용 라이선스 식별자 */
  allowedLicenses: z
    .array(z.string().min(1))
    .default(["apache-2.0", "mit", "llama3.1", "llama3.2", "llama3.3", "gemma"]),
});

// -----------------------------------------------------------------------------
// 경로
// -----------------------------------------------------------------------------

export const pathsSchema = z.object({
  /** GGUF 모델 파일 폴더. models.jsonc의 file 경로는 이 폴더 기준이다. */
  modelsDir: z.string().default("data/models"),
  /** Tool이 접근할 수 있는 작업 폴더. 이 폴더 밖의 파일은 읽을 수 없다. */
  workspaceDir: z.string().default("data/workspace"),
  /** 실행 기록(JSONL)과 llama-server 로그 폴더 */
  logsDir: z.string().default("data/logs"),
  /** [Phase 2] 업로드한 문서 원본 보관 폴더 (문서마다 하위 폴더) */
  documentsDir: z.string().default("data/documents"),
  /** [Phase 2] write_file·propose_patch 적용 전 원본 백업 폴더 */
  backupsDir: z.string().default("data/backups"),
  /** [Phase 2] SQLite DB 파일 (문서·청크·검색 색인) */
  databaseFile: z.string().default("data/app.db"),
});

// -----------------------------------------------------------------------------
// 로그 보존 (src/server/logs/log-retention.ts)
// -----------------------------------------------------------------------------

export const logsSchema = z.object({
  /**
   * 로그 폴더(paths.logsDir)의 .log/.jsonl 파일 보존 기간(일).
   * 마지막 기록 시각이 이보다 오래된 파일은 자동으로 지운다. 0이면 지우지 않는다(무기한 보존).
   */
  retentionDays: z.number().int().min(0).max(3_650).default(5),
});

// -----------------------------------------------------------------------------
// [Phase 2] 임베딩 서버 (문서 의미 검색용) – 설계서 §4.3
// -----------------------------------------------------------------------------

export const embeddingSchema = z.object({
  /** 임베딩 사용 여부. false면 키워드 검색만 한다. */
  enabled: z.boolean().default(true),
  /** 임베딩 모델 ID (models.jsonc의 kind: "embedding" 항목) */
  modelId: z.string().min(1).default("embeddinggemma-300m-q8"),
  /** true: 앱이 임베딩용 llama-server를 직접 실행 / false: externalBaseUrl에 접속만 */
  manageProcess: z.boolean().default(true),
  /** manageProcess=false일 때 접속할 주소 */
  externalBaseUrl: z.string().url().default("http://127.0.0.1:8082"),
  /**
   * manageProcess=false일 때 외부 임베딩 서버에 보낼 API 키 (Authorization: Bearer).
   * 외부 llama-server의 --api-key 값과 같아야 한다. 생략하면 인증 없이 호출한다.
   */
  externalApiKey: z.string().min(1).max(512).optional(),
  /** 임베딩 llama-server 포트 (채팅 서버와 달라야 함) */
  port: z.number().int().min(1).max(65_535).default(8082),
  /** 임베딩 서버 스레드 수. 채팅 추론과 CPU를 나눠 쓰므로 작게 */
  threads: z.number().int().min(1).max(32).default(2),
  /** 임베딩 컨텍스트(토큰). 청크 크기보다 커야 한다. */
  contextSize: z.number().int().min(512).max(8_192).default(2_048),
  /** 한 번에 임베딩할 청크 수 */
  batchSize: z.number().int().min(1).max(128).default(16),
  /** 임베딩 요청 1회 타임아웃(초) */
  requestTimeoutSec: z.number().int().min(5).max(600).default(120),
});

// -----------------------------------------------------------------------------
// [Phase 2] 문서 수집·검색 (RAG) – 설계서 §7
// -----------------------------------------------------------------------------

export const ragSchema = z.object({
  /** 검색 결과로 모델에 넘기는 청크 수 */
  topK: z.number().int().min(1).max(20).default(5),
  /** 청크 목표 크기(추정 토큰) */
  chunkTokens: z.number().int().min(100).max(1_500).default(500),
  /** 청크 겹침 비율 */
  chunkOverlapRatio: z.number().min(0).max(0.5).default(0.15),
  /** 키워드·벡터 결과 병합(RRF) 상수. 클수록 순위 차이를 완만하게 반영 */
  rrfK: z.number().int().min(1).max(200).default(60),
  /** 각 검색 방식에서 뽑는 후보 수 */
  candidatePoolSize: z.number().int().min(5).max(200).default(30),
  /** 검색 결과 청크 1개당 모델에 넘기는 최대 글자 수 */
  maxCharsPerChunk: z.number().int().min(200).max(5_000).default(1_200),
  /** 업로드 최대 파일 크기(MB) */
  maxUploadMb: z.number().int().min(1).max(2_000).default(100),
  /** 업로드 요청 1건에 담을 수 있는 최대 파일 수 (요청 전체 크기 상한 = 파일당 한도 × 이 값) */
  maxFilesPerUpload: z.number().int().min(1).max(100).default(10),
  /** 문서 수집 동시 작업 수 (채팅 추론 CPU 보호를 위해 1 권장) */
  ingestConcurrency: z.number().int().min(1).max(4).default(1),
  /** 최종 답변의 인용 번호가 실제 검색 결과에 있는지 검증 */
  verifyCitations: z.boolean().default(true),
});

// -----------------------------------------------------------------------------
// [Phase 2] OCR – 설계서 §7.4
// -----------------------------------------------------------------------------

export const ocrSchema = z.object({
  /** OCR 사용 여부. false면 스캔 페이지는 "텍스트 없음"으로 남는다. */
  enabled: z.boolean().default(true),
  /** tesseract.exe 경로 (반입 위치) */
  tesseractPath: z.string().default("bin/tesseract/tesseract.exe"),
  /** 학습 데이터(tessdata) 폴더. kor.traineddata 등이 있어야 한다. */
  tessdataDir: z.string().default("bin/tesseract/tessdata"),
  /** 인식 언어 (Tesseract 언어 코드) */
  languages: z.array(z.enum(["kor", "kor_vert", "eng"])).min(1).default(["kor", "eng"]),
  /** 페이지 렌더링 해상도(DPI). 300 권장 */
  dpi: z.number().int().min(150).max(600).default(300),
  /** 텍스트 레이어 글자 수가 이보다 적은 페이지를 OCR 대상으로 본다. */
  minTextChars: z.number().int().min(0).max(1_000).default(30),
  /** 페이지 평균 신뢰도가 이보다 낮으면 "검토 필요"로 표시 (0~100) */
  minConfidence: z.number().int().min(0).max(100).default(70),
  /** 동시 OCR 작업 수 */
  workers: z.number().int().min(1).max(6).default(2),
  /** 페이지 1장 OCR 제한 시간(초) */
  pageTimeoutSec: z.number().int().min(10).max(600).default(120),
  /** Tesseract 페이지 분할 모드(--psm). 3 = 자동 */
  psm: z.number().int().min(0).max(13).default(3),
  /**
   * [Phase 4] 기울기 보정 (설계서 §7.4 전처리)
   * 스캔이 비뚤어진 페이지의 각도를 ±maxDeskewDeg 범위에서 추정해 바로 세운 뒤 OCR 한다.
   */
  deskew: z.boolean().default(true),
  maxDeskewDeg: z.number().min(1).max(15).default(10),
  /**
   * [Phase 4] VLM 보정 (설계서 §7.4) – 기본 꺼짐
   * 신뢰도가 낮은 페이지만, 채팅이 한가할 때 백그라운드에서 이미지 입력 모델(mmproj가 있는 모델)로 다시 읽는다.
   * 두 결과(Tesseract·VLM)가 충분히 비슷하면 VLM 결과를 자동 채택하고, 아니면 검토 화면에 후보로 보여 준다.
   */
  vlm: z
    .object({
      enabled: z.boolean().default(false),
      /** 확인 주기(초): 이 간격마다 보정할 페이지가 있는지 본다. */
      intervalSec: z.number().int().min(10).max(3_600).default(60),
      /** 한 번에 처리할 최대 페이지 수 */
      maxPagesPerRound: z.number().int().min(1).max(50).default(3),
      /** 대기열이 이 시간(초) 이상 비어 있어야 시작 (채팅 우선) */
      minIdleSec: z.number().int().min(0).max(600).default(30),
      /** VLM에 보낼 이미지 긴 변(px). 클수록 정확하지만 느리다. */
      imageMaxPx: z.number().int().min(512).max(2_048).default(1_280),
      /** 페이지 1장 보정 제한 시간(초) */
      pageTimeoutSec: z.number().int().min(30).max(1_800).default(300),
      /** 응답 최대 토큰 */
      maxTokens: z.number().int().min(256).max(8_192).default(2_048),
      /** 두 결과의 유사도(0~1)가 이 값 이상이면 VLM 결과를 자동 채택하고 "검토 필요"를 해제 */
      autoAcceptSimilarity: z.number().min(0).max(1).default(0.6),
    })
    .prefault({}),
});

// -----------------------------------------------------------------------------
// [Phase 2] 승인 – 설계서 §5.1-d, §8.4
// -----------------------------------------------------------------------------

export const approvalSchema = z.object({
  /** 승인 요청에 응답이 없을 때 자동 거부까지 기다리는 시간(초) */
  timeoutSec: z.number().int().min(30).max(1_800).default(300),
  /** write_file / propose_patch 승인 방식: ask(매번 확인) / deny(사용 안 함) */
  fileWrite: z.enum(["ask", "deny"]).default("ask"),
});

// -----------------------------------------------------------------------------
// [Phase 2] MCP 서버 – 설계서 §11.2 ③
// -----------------------------------------------------------------------------

export const mcpSchema = z.object({
  /** /mcp 엔드포인트 사용 여부 (인증·요청 수 제한은 gateway 설정을 따름) */
  enabled: z.boolean().default(true),
  /** IDE에서 쓸 수 있는 가상 Agent 모델(agent/docs, agent/data) 노출 여부 */
  exposeVirtualAgents: z.boolean().default(true),
  /** JSON-RPC 배치(배열) 1건에 담을 수 있는 최대 메시지 수. 넘으면 하나도 실행하지 않고 오류 */
  maxBatchSize: z.number().int().min(1).max(200).default(20),
});

// -----------------------------------------------------------------------------
// 최상위 설정
// -----------------------------------------------------------------------------

export const agentConfigSchema = z.object({
  /**
   * 운영 모드
   *  - single : 단일 사용자. 로그인 없이 이 PC의 관리자(admin)로 동작
   *  - multi  : 다중 사용자(최대 ~4명). 로그인 필수, 사용자별 작업 폴더·컬렉션·실행 기록, 대기열 공정성
   */
  mode: z.enum(["single", "multi"]).default("single"),
  paths: pathsSchema.prefault({}),
  agent: agentLimitsSchema.prefault({}),
  llm: llmSchema.prefault({}),
  queue: queueSchema.prefault({}),
  tools: toolsSchema.prefault({}),
  data: dataSchema.prefault({}),
  gateway: gatewaySchema.prefault({}),
  runtime: runtimeSchema.prefault({}),
  modelPolicy: modelPolicySchema.prefault({}),
  logs: logsSchema.prefault({}),
  // ---- Phase 2 ----
  embedding: embeddingSchema.prefault({}),
  rag: ragSchema.prefault({}),
  ocr: ocrSchema.prefault({}),
  approval: approvalSchema.prefault({}),
  shell: shellPolicySchema.prefault({}),
  mcp: mcpSchema.prefault({}),
  // ---- Phase 3 ----
  users: usersSchema.prefault({}),
  network: networkSchema.prefault({}),
  // ---- Phase 4 ----
  context: contextSchema.prefault({}),
  completion: completionSchema.prefault({}),
  plugins: pluginsSchema.prefault({}),
  eval: evalSchema.prefault({}),
});
export type AgentConfig = z.infer<typeof agentConfigSchema>;

// -----------------------------------------------------------------------------
// 요청별 상한 덮어쓰기 (채팅 화면의 "실행 제한" 폼)
// -----------------------------------------------------------------------------

/**
 * 채팅 요청 1건에서 낮춰 쓸 수 있는 상한 항목.
 * 서버는 받은 값을 설정 파일 값(정책 최대치) 이하로 잘라서 적용한다.
 */
export const runLimitsOverrideSchema = z
  .object({
    maxIterations: agentLimitsSchema.shape.maxIterations.unwrap(),
    maxTotalToolCalls: agentLimitsSchema.shape.maxTotalToolCalls.unwrap(),
    maxGeneratedTokens: agentLimitsSchema.shape.maxGeneratedTokens.unwrap(),
    maxTotalTokens: agentLimitsSchema.shape.maxTotalTokens.unwrap(),
    maxWallTimeSec: agentLimitsSchema.shape.maxWallTimeSec.unwrap(),
    maxTokensPerResponse: llmSchema.shape.maxTokensPerResponse.unwrap(),
    temperature: llmSchema.shape.temperature.unwrap(),
  })
  .partial();
export type RunLimitsOverride = z.infer<typeof runLimitsOverrideSchema>;
