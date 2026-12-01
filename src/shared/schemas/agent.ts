/**
 * Agent 실행 요청 DTO 스키마
 * =============================================================================
 * 웹 UI → POST /api/agent/run 요청 본문의 형식을 정의한다.
 * Controller(Route Handler)에서 이 스키마로 검증한 뒤 AgentService에 넘긴다.
 */
import { z } from "zod";
import { runLimitsOverrideSchema } from "./config";

/**
 * 업무 모드 (설계서 §8.1 Tool 팩)
 * - general : 일반 질문. 공통 Tool + 파일 읽기
 * - docs    : [Phase 2] 문서 질의응답. 문서 컬렉션 검색(RAG) + 인용
 * - code    : 코드 보조. 파일 목록·읽기·코드 검색 + 수정 제안(승인 후 적용) + 쉘(정책)
 * - data    : 데이터 처리. CSV/Parquet 등 스키마 확인·SQL 질의 + 파일 저장(승인) + 쉘(정책)
 */
export const agentModeSchema = z.enum(["general", "docs", "code", "data"]);
export type AgentMode = z.infer<typeof agentModeSchema>;

/** 화면에 표시할 업무 모드 이름 */
export const AGENT_MODE_LABELS: Record<AgentMode, string> = {
  general: "일반",
  docs: "문서",
  code: "코드",
  data: "데이터",
};

/**
 * 대화 기록 1건.
 * 서버가 대화를 저장하지 않으므로, 클라이언트가 이전 대화(사용자 질문과 최종 답변)를
 * 매 요청에 함께 보낸다. Tool 호출 중간 과정은 보내지 않는다(컨텍스트 절약).
 */
export const conversationMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  /** 메시지 본문. 비정상적으로 큰 입력을 막기 위해 100,000자로 제한 */
  content: z.string().max(100_000),
});
export type ConversationMessage = z.infer<typeof conversationMessageSchema>;

/** POST /api/agent/run 요청 본문 */
export const runRequestSchema = z.object({
  /** 대화 기록. 마지막 항목은 반드시 사용자 질문이어야 한다. */
  messages: z
    .array(conversationMessageSchema)
    .min(1)
    .max(200)
    .refine((list) => list.at(-1)?.role === "user", {
      message: "마지막 메시지는 사용자 질문이어야 합니다.",
    })
    .refine((list) => (list.at(-1)?.content.trim().length ?? 0) > 0, {
      message: "질문 내용이 비어 있습니다.",
    }),
  /** 업무 모드 (기본: 일반) */
  mode: agentModeSchema.default("general"),
  /** 이번 실행에만 적용할 상한 (설정값 이하로만 적용됨) */
  limits: runLimitsOverrideSchema.optional(),
  /**
   * [Phase 2] 채팅 세션 ID (브라우저 탭마다 생성).
   * "이 세션 동안 허용" 승인을 같은 세션 안에서만 유효하게 하는 데 쓴다.
   */
  sessionId: z.string().uuid().optional(),
  /** [Phase 2] 문서 모드에서 검색할 컬렉션 ID. 생략하면 전체 컬렉션 */
  collectionIds: z.array(z.string().min(1)).max(50).optional(),
  /**
   * 이번 대화에서 쓸 하위 작업 폴더 (작업 폴더 기준 상대 경로, 예: "보고서/2026").
   * 생략하거나 비우면 작업 폴더 전체. 지정하면 모든 Tool·플러그인이 이 폴더 안에서만 동작한다.
   */
  workDir: z.string().max(500).optional(),
});
export type RunRequest = z.infer<typeof runRequestSchema>;
