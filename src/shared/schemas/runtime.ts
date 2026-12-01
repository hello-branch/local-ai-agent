/**
 * 런타임 제어 요청 DTO
 * =============================================================================
 * POST /api/runtime 요청 본문. 화면 상단의 [모델 시작]/[모델 종료] 버튼이 보낸다.
 */
import { z } from "zod";
import { llmModeSchema } from "./config";

export const runtimeActionSchema = z.discriminatedUnion("action", [
  /** 모델 시작. mode를 생략하면 설정의 llm.defaultMode를 쓴다. */
  z.object({ action: z.literal("start"), mode: llmModeSchema.optional() }),
  /** 모델 종료 */
  z.object({ action: z.literal("stop") }),
]);
export type RuntimeAction = z.infer<typeof runtimeActionSchema>;
