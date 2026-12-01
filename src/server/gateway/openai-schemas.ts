/**
 * OpenAI 호환 게이트웨이 요청 DTO (설계서 §11.3)
 * =============================================================================
 * IDE 확장(Continue, ProxyAI 등)이 보내는 /v1/chat/completions 요청 형식.
 * 확장마다 추가 필드가 다르므로 알 수 없는 필드가 있어도 검증은 통과(loose)시키고,
 * 게이트웨이가 실제로 사용하는 필드만 검증한다.
 *
 * ※ 통과시킨 필드를 llama-server로 그대로 넘기지는 않는다. 패스스루 본문은
 *   gateway-service.ts의 buildPassthroughBody()가 허용 목록 필드만 골라 만든다.
 *   (n_predict 등 llama.cpp 전용 필드로 max_tokens 상한을 우회하지 못하게 하기 위함)
 */
import { z } from "zod";

/** 메시지 본문: 문자열 또는 멀티파트 배열([{type:"text",text:"..."}]) */
const contentSchema = z.union([
  z.string(),
  z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
  z.null(),
]);

export const gatewayMessageSchema = z.looseObject({
  role: z.enum(["system", "developer", "user", "assistant", "tool"]),
  content: contentSchema.optional(),
  name: z.string().optional(),
  tool_call_id: z.string().optional(),
  tool_calls: z
    .array(
      z.looseObject({
        id: z.string(),
        type: z.literal("function").default("function"),
        function: z.object({ name: z.string(), arguments: z.string() }),
      }),
    )
    .optional(),
});
export type GatewayMessage = z.infer<typeof gatewayMessageSchema>;

export const gatewayToolSchema = z.looseObject({
  type: z.literal("function"),
  function: z.looseObject({
    name: z.string().min(1),
    description: z.string().default(""),
    parameters: z.record(z.string(), z.unknown()).default({ type: "object", properties: {} }),
  }),
});

export const chatCompletionRequestSchema = z.looseObject({
  /** local/fast, local/quality 또는 실제 모델 ID */
  model: z.string().default("local/quality"),
  messages: z.array(gatewayMessageSchema).min(1),
  stream: z.boolean().default(false),
  max_tokens: z.number().int().positive().optional(),
  /** 최신 OpenAI 규격의 max_tokens 대체 필드 */
  max_completion_tokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  tools: z.array(gatewayToolSchema).optional(),
});
export type ChatCompletionRequest = z.infer<typeof chatCompletionRequestSchema>;

/**
 * [Phase 4] POST /v1/completions – 코드 자동완성(FIM) 요청 (OpenAI 레거시 Completions 형식)
 * IDE 확장은 커서 앞 코드를 prompt, 뒤 코드를 suffix로 보낸다.
 */
export const completionRequestSchema = z.looseObject({
  model: z.string().default("local/completion"),
  /** 커서 앞 코드. 배열이면 첫 항목만 쓴다(자동완성은 요청 1건 = 커서 1곳). */
  prompt: z.union([z.string(), z.array(z.string()).min(1)]).transform((v) => (Array.isArray(v) ? v[0]! : v)),
  /** 커서 뒤 코드 */
  suffix: z.string().default(""),
  max_tokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  stop: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((v) => (v === undefined ? undefined : Array.isArray(v) ? v.slice(0, 8) : [v])),
  stream: z.boolean().default(false),
});
export type CompletionRequestBody = z.infer<typeof completionRequestSchema>;

/** 멀티파트 본문을 문자열 하나로 합친다. (이미지 등 텍스트가 아닌 파트는 무시) */
export function flattenContent(content: GatewayMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!content) return "";
  return content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}
