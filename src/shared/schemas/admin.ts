/**
 * 관리 기능 DTO – 모델 관리·관리자 정책·사용자 개인 설정·감사 (설계서 §9, §10, §13) – [Phase 3]
 * =============================================================================
 */
import { z } from "zod";
import { modelEntrySchema } from "./model";
import { runLimitsOverrideSchema } from "./config";

// -----------------------------------------------------------------------------
// 모델 관리 (설계서 §10.3)
// -----------------------------------------------------------------------------

/**
 * POST /api/admin/models – 모델 등록
 * 레이어 수·최대 컨텍스트·양자화·파라미터 수·KV 크기는 생략하면 GGUF 헤더에서 자동으로 채운다.
 */
export const registerModelSchema = modelEntrySchema.extend({
  quantization: modelEntrySchema.shape.quantization.optional(),
  paramsB: modelEntrySchema.shape.paramsB.optional(),
  layerCount: modelEntrySchema.shape.layerCount.optional(),
  maxContext: modelEntrySchema.shape.maxContext.optional(),
});
export type RegisterModelInput = z.infer<typeof registerModelSchema>;

/** PATCH /api/admin/models/:id – 수정 가능한 항목 (파일·ID는 바꿀 수 없음) */
export const updateModelSchema = modelEntrySchema
  .pick({
    displayName: true,
    vendor: true,
    vendorCountry: true,
    baseModel: true,
    license: true,
    toolCallMode: true,
    enabled: true,
    notes: true,
    embeddingQueryPrefix: true,
    embeddingDocumentPrefix: true,
  })
  .partial();
export type UpdateModelInput = z.infer<typeof updateModelSchema>;

/** 폴더 스캔 결과 – 등록되지 않은 GGUF 파일과 헤더에서 읽은 정보 */
export interface ScannedModelFile {
  file: string;
  sizeBytes: number;
  /** GGUF 헤더에서 읽은 값 (읽지 못하면 null) */
  metadata: {
    name: string | null;
    architecture: string | null;
    license: string | null;
    baseModels: string[];
    layerCount: number | null;
    maxContext: number | null;
    quantization: string | null;
    paramsB: number | null;
    kvCacheBytesPerTokenF16: number | null;
    isEmbedding: boolean;
    tokenizer: string | null;
  } | null;
  /** 헤더만으로 판단한 정책 위반 (금지 키워드 등) */
  policyViolations: string[];
  /** 모델 카탈로그(data/model-catalog.json)에 있는 항목이면 미리 채울 값 */
  catalog: Partial<RegisterModelInput> | null;
  error: string | null;
}

/** 벤치마크 결과 (설계서 §12) */
export interface ModelBenchmark {
  testedAt: string;
  /** 생성 속도(토큰/초) */
  tokensPerSec: number | null;
  /** 한국어 Tool 호출 스모크 테스트 통과율 (0~1) */
  toolAccuracy: number;
  cases: { name: string; ok: boolean; detail: string }[];
  /**
   * [Phase 4] 최근 품질 평가 결과 (설계서 §12) – 세트별 통과율 0~1, 평가하지 않은 세트는 null
   */
  eval?: { runId: string; evaluatedAt: string; tool: number | null; rag: number | null; data: number | null } | null;
}

// -----------------------------------------------------------------------------
// 관리자 정책 (설계서 §9.1 – 설정 계층 3단계)
// -----------------------------------------------------------------------------

/** 사용자가 바꿀 수 있는 실행 제한 항목 (잠금 대상) */
export const LIMIT_KEYS = [
  "maxIterations",
  "maxTotalToolCalls",
  "maxGeneratedTokens",
  "maxTotalTokens",
  "maxWallTimeSec",
  "maxTokensPerResponse",
  "temperature",
] as const;
export const limitKeySchema = z.enum(LIMIT_KEYS);
export type LimitKey = z.infer<typeof limitKeySchema>;

/**
 * PUT /api/admin/policy – 관리자 정책
 * 설정 파일 값 위에 덮어쓰는 값과, 사용자가 바꿀 수 없게 잠그는 항목을 정한다.
 * 비워 둔 항목은 설정 파일 값을 그대로 쓴다.
 */
export const adminPolicySchema = z.object({
  /** 실행 상한(정책 최대치) 덮어쓰기 */
  limits: z
    .object({
      maxIterations: z.number().int().min(1).max(50),
      maxToolCallsPerIteration: z.number().int().min(1).max(10),
      maxTotalToolCalls: z.number().int().min(1).max(200),
      maxGeneratedTokens: z.number().int().min(500).max(100_000),
      maxTotalTokens: z.number().int().min(1_000).max(1_000_000),
      maxWallTimeSec: z.number().int().min(10).max(3_600),
      maxTokensPerResponse: z.number().int().min(64).max(8_192),
      temperature: z.number().min(0).max(2),
      gracefulStop: z.boolean(),
    })
    .partial()
    .default({}),
  /** 잠금: 사용자 개인 설정·요청에서 바꿀 수 없는 항목 (항상 정책 값 사용) */
  locked: z.array(limitKeySchema).default([]),
  /** 쉘 Tool 사용 여부 (설정 파일 shell.mode 덮어쓰기) */
  shellMode: z.enum(["disabled", "enabled"]).optional(),
  /** IDE 게이트웨이 분당 요청 수 */
  gatewayMaxRequestsPerMinute: z.number().int().min(1).max(600).optional(),
  /** 사용자 일일 토큰 한도 기본값 */
  defaultDailyTokenQuota: z.number().int().min(0).max(100_000_000).optional(),
  /** 모델 지정 (설정 파일 llm.fastModelId / llm.qualityModelId / embedding.modelId 덮어쓰기) */
  fastModelId: z.string().min(1).optional(),
  qualityModelId: z.string().min(1).optional(),
  embeddingModelId: z.string().min(1).optional(),
});
export type AdminPolicy = z.infer<typeof adminPolicySchema>;

/** PUT /api/me/settings – 사용자 개인 기본 실행 제한 (정책 상한 이하로만 저장) */
export const userSettingsSchema = runLimitsOverrideSchema;
export type UserSettings = z.infer<typeof userSettingsSchema>;

// -----------------------------------------------------------------------------
// 감사·사용량 (설계서 §13)
// -----------------------------------------------------------------------------

/**
 * 감사 기록 종류
 *  - tool     : Agent Tool 호출
 *  - approval : 승인 요청 결과
 *  - admin    : 관리 작업 (모델·사용자·정책·컬렉션)
 *  - auth     : 로그인·로그아웃·API 키
 */
export type AuditKind = "tool" | "approval" | "admin" | "auth";

export interface AuditRecord {
  id: number;
  at: string;
  userId: string | null;
  username: string | null;
  kind: AuditKind;
  action: string;
  target: string | null;
  ok: boolean;
  detail: unknown;
  runId: string | null;
  ip: string | null;
}

/** GET /api/audit 조회 조건 */
export const auditQuerySchema = z.object({
  kind: z.enum(["tool", "approval", "admin", "auth"]).optional(),
  userId: z.string().optional(),
  /** 이 ID보다 작은 기록부터 (페이지 넘김) */
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/**
 * DELETE /api/admin/logs – 감사 로그·실행 기록 삭제 (관리자 전용)
 *  - target       : audit(감사 로그) / runs(실행 기록) / all(둘 다)
 *  - olderThanDays: 이 일수보다 오래된 기록만 삭제. 생략하면 전체 삭제(초기화)
 */
export const logPurgeSchema = z.object({
  target: z.enum(["audit", "runs", "all"]),
  olderThanDays: z.number().int().min(1).max(3_650).optional(),
});
export type LogPurgeInput = z.infer<typeof logPurgeSchema>;

/** 삭제 결과 (지운 건수) */
export interface LogPurgeResult {
  auditLogs: number;
  runs: number;
}

/** 실행 기록 요약 (관리 화면) */
export interface RunSummary {
  id: string;
  userId: string | null;
  username: string | null;
  channel: string;
  mode: string;
  modelId: string;
  startedAt: string;
  stopReason: string;
  iterations: number;
  toolCalls: number;
  totalTokens: number;
  elapsedMs: number;
  tokensPerSec: number | null;
  questionPreview: string;
}

// -----------------------------------------------------------------------------
// [Phase 4] 플러그인 Tool – 설계서 §14
// -----------------------------------------------------------------------------

/** 플러그인 상태: enabled(사용 중) / disabled(승인 전·중지) / changed(승인 후 파일 변경 → 재승인 필요) / error(형식 오류) */
export type PluginStatus = "enabled" | "disabled" | "changed" | "error";

/** 관리 화면 플러그인 정보 */
export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string | null;
  status: PluginStatus;
  error: string | null;
  /** 무결성 해시 (plugin.json + 실행 파일) */
  hash: string | null;
  approvedAt: string | null;
  tools: {
    name: string;
    description: string;
    type: "command" | "http";
    riskLevel: "safe" | "moderate" | "dangerous";
    modes: string[];
    /** 실행 대상 (예: "node count.mjs", "POST http://10.0.0.5/api") */
    target: string;
  }[];
}

/** PUT /api/admin/plugins/:id */
export const updatePluginSchema = z.object({ enabled: z.boolean() });

// -----------------------------------------------------------------------------
// [Phase 4] 품질 평가 – 설계서 §12
// -----------------------------------------------------------------------------

/** 평가 세트: tool(Tool 선택) / rag(문서 질의) / data(데이터 질의) */
export const evalSetSchema = z.enum(["tool", "rag", "data"]);
export type EvalSetName = z.infer<typeof evalSetSchema>;
export const EVAL_SET_LABELS: Record<EvalSetName, string> = {
  tool: "Tool 선택 (tool-ko)",
  rag: "문서 질의 (rag-ko)",
  data: "데이터 질의 (data-ko)",
};

/** POST /api/admin/eval – 평가 시작 */
export const startEvalSchema = z.object({
  sets: z.array(evalSetSchema).min(1, "평가 세트를 하나 이상 고르세요.").default(["tool", "rag", "data"]),
  /** 세트마다 앞에서부터 이 개수만 실행 (빠른 확인용, 생략하면 전부) */
  limitPerSet: z.number().int().min(1).max(500).optional(),
});
export type StartEvalInput = z.infer<typeof startEvalSchema>;

/** 세트별 점수 */
export interface EvalSetSummary {
  set: EvalSetName;
  total: number;
  passed: number;
  /** 통과율 (0~1) */
  accuracy: number;
  /** 세부 지표 (예: toolSelection, argsValid, answerContains, citation, refusal) – 해당 문항 중 비율 0~1 */
  metrics: Record<string, number>;
  /** 문항 평균 소요 시간(ms) */
  avgDurationMs: number;
}

export type EvalRunStatus = "running" | "completed" | "cancelled" | "error";

/** 평가 실행 정보 */
export interface EvalRunInfo {
  id: string;
  modelId: string | null;
  sets: EvalSetName[];
  status: EvalRunStatus;
  total: number;
  done: number;
  startedAt: string;
  finishedAt: string | null;
  startedBy: string | null;
  summary: EvalSetSummary[] | null;
  error: string | null;
}

/** 문항별 결과 */
export interface EvalCaseResult {
  set: EvalSetName;
  caseId: string;
  passed: boolean;
  /** 항목별 판정 (해당 없음은 null) */
  scores: Record<string, boolean | null>;
  question: string;
  answer: string;
  tools: { name: string; ok: boolean }[];
  stopReason: string | null;
  durationMs: number;
  tokens: number;
  error: string | null;
}
