/**
 * 모델 등록 정보 스키마
 * =============================================================================
 * config/models.jsonc에 적는 모델 1건의 형식을 정의한다. (설계서 §10.2)
 *
 * Phase 1에서는 관리자가 models.jsonc에 직접 모델을 적는다.
 * Phase 3에서 모델 관리 화면(스캔/추가/삭제, GGUF 헤더 자동 파싱)이 같은 스키마를 쓴다.
 */
import { z } from "zod";

/**
 * Tool 호출 방식 (설계서 §5.2)
 * - native      : llama-server --jinja가 모델 고유 템플릿으로 tool_calls를 만들어 준다.
 *                 (Llama 3.1, Granite, Mistral, Phi-4-mini 등)
 * - json_schema : 네이티브 Tool 템플릿이 없는 모델(Gemma 3 등)용.
 *                 응답을 JSON Schema로 강제해 {"type":"tool_call",...} 형식으로만 답하게 한다.
 */
export const toolCallModeSchema = z.enum(["native", "json_schema"]);
export type ToolCallMode = z.infer<typeof toolCallModeSchema>;

export const modelEntrySchema = z.object({
  /** 모델 고유 ID. 영문 소문자·숫자·점·하이픈만 사용 (설정 파일에서 이 ID로 참조) */
  id: z.string().regex(/^[a-z0-9][a-z0-9.-]*$/, "영문 소문자, 숫자, '.', '-'만 사용할 수 있습니다."),
  /** 화면 표시 이름 */
  displayName: z.string().min(1),
  /** 모델 종류. Phase 1은 채팅 모델만 사용한다. */
  kind: z.enum(["chat", "embedding", "completion"]).default("chat"),
  /** GGUF 파일 경로 (paths.modelsDir 기준 상대 경로 또는 절대 경로) */
  file: z.string().min(1),
  /** 이미지 입력용 프로젝터 파일(mmproj). Phase 4 OCR 보정에서 사용 */
  mmprojFile: z.string().optional(),
  /** 개발사 이름 */
  vendor: z.string().min(1),
  /** 개발사 국가 코드 (ISO 3166-1 alpha-2, 예: US, KR, FR) */
  vendorCountry: z.string().length(2),
  /** 베이스 모델(파생 계보). 파인튜닝 모델이면 원본 모델을 적는다. */
  baseModel: z.string().min(1),
  /** 라이선스 식별자 (예: apache-2.0, mit, llama3.1, gemma) */
  license: z.string().min(1),
  /** 양자화 방식 (예: Q4_K_M) */
  quantization: z.string().min(1),
  /** 파라미터 수(십억 단위, 예: 8) */
  paramsB: z.number().positive(),
  /** 트랜스포머 레이어 수. GPU 레이어 자동 계산에 쓴다. */
  layerCount: z.number().int().positive(),
  /** 모델이 지원하는 최대 컨텍스트 길이 */
  maxContext: z.number().int().positive(),
  /** Tool 호출 방식 */
  toolCallMode: toolCallModeSchema,
  /**
   * 토큰 1개당 KV 캐시 크기(바이트, f16 기준).
   * = 레이어 수 × KV 헤드 수 × 헤드 차원 × 2(K,V) × 2바이트
   * 생략하면 파라미터 수로 대략 추정한다. GPU 레이어 계산 정확도를 높이려면 적어 둔다.
   */
  kvCacheBytesPerTokenF16: z.number().int().positive().optional(),
  /**
   * [임베딩 모델 전용] 검색어 앞에 붙이는 지시문.
   * 임베딩 모델마다 학습 형식이 다르다. 예) EmbeddingGemma: "task: search result | query: ", e5: "query: "
   */
  embeddingQueryPrefix: z.string().default(""),
  /** [임베딩 모델 전용] 문서 청크 앞에 붙이는 지시문. 예) EmbeddingGemma: "title: none | text: ", e5: "passage: " */
  embeddingDocumentPrefix: z.string().default(""),
  /** false면 목록에는 보이지만 로드할 수 없다. */
  enabled: z.boolean().default(true),
  /** 관리자 메모 */
  notes: z.string().optional(),
});
export type ModelEntry = z.infer<typeof modelEntrySchema>;

/** models.jsonc 파일 전체 형식 */
export const modelRegistryFileSchema = z.object({
  models: z.array(modelEntrySchema),
});
export type ModelRegistryFile = z.infer<typeof modelRegistryFileSchema>;

/** 정책 검사 결과가 붙은 모델 정보 (API 응답·화면 표시용) */
export interface ModelInfo extends ModelEntry {
  /** 정책 검사 통과 여부 */
  policyPassed: boolean;
  /** 정책 위반 사유 목록 (통과 시 빈 배열) */
  policyViolations: string[];
  /** GGUF 파일 존재 여부 */
  fileExists: boolean;
  /** 파일 크기(바이트). 파일이 없으면 null */
  fileSizeBytes: number | null;
  /** [Phase 3] 벤치마크 결과 (없으면 null) */
  benchmark?: {
    testedAt: string;
    tokensPerSec: number | null;
    toolAccuracy: number;
    cases: { name: string; ok: boolean; detail: string }[];
    /** [Phase 4] 최근 품질 평가 세트별 통과율 */
    eval?: { runId: string; evaluatedAt: string; tool: number | null; rag: number | null; data: number | null } | null;
  } | null;
}
