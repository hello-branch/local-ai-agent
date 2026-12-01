/**
 * 플러그인 매니페스트(plugin.json) 형식과 검증 (설계서 §14 tools/plugins) – [Phase 4]
 * =============================================================================
 * 플러그인 = 사내 업무 시스템·스크립트를 Agent Tool로 연결하는 꾸러미.
 * 코드 수정·재빌드 없이 plugins/<플러그인ID>/plugin.json 을 두고 관리 화면에서 승인하면 쓸 수 있다.
 *
 * 예) plugins/business-days/plugin.json
 *   {
 *     "id": "business-days",                 ← 폴더 이름과 같아야 함 (영문 소문자·숫자·-)
 *     "name": "영업일 계산", "version": "1.0.0",
 *     "description": "두 날짜 사이의 영업일 수를 계산합니다.",
 *     "tools": [{
 *       "name": "count_business_days",       ← 영문 snake_case, 기본 Tool과 이름이 겹치면 안 됨
 *       "description": "모델이 읽는 설명 (언제 쓰는 Tool인지 한국어로 구체적으로)",
 *       "parameters": { "type": "object", "properties": { "from": { "type": "string", "description": "시작일 YYYY-MM-DD" } }, "required": ["from"] },
 *       "riskLevel": "safe",                  ← safe: 바로 실행 / moderate·dangerous: 웹에서 매번 승인, IDE·MCP에서는 숨김
 *       "modes": ["general", "data"],         ← 이 Tool을 보여 줄 업무 모드
 *       "type": "command",
 *       "command": { "runtime": "node", "entry": "count.mjs", "timeoutSec": 10 }
 *     }]
 *   }
 *
 * 실행 방식
 *   - command: 플러그인 폴더 안의 실행 파일만 실행한다.
 *       runtime "node" → 앱의 Node.js로 entry 스크립트(.js/.mjs/.cjs) 실행
 *       runtime "exe"  → entry 실행 파일(.exe) 직접 실행 (쉘을 거치지 않음 → 명령 주입 불가)
 *     입력 인자(JSON)는 표준입력으로, 결과는 표준출력(UTF-8 텍스트)으로 주고받는다.
 *     args에 "{{필드}}"를 쓰면 해당 인자 값으로 바뀐다(인자 하나 = 값 하나, 쉘 해석 없음).
 *   - http: 사내 시스템 API 호출. 호스트가 설정 plugins.allowedHosts에 있어야 한다.
 *       GET이면 인자를 쿼리 문자열로, POST면 JSON 본문으로 보낸다.
 *
 * 인자 형식(parameters)은 JSON Schema의 일부만 지원한다(모델이 이해하기 쉬운 평평한 객체):
 *   string(enum·minLength·maxLength), number·integer(minimum·maximum), boolean, 위 타입들의 array
 */
import { z } from "zod";

/** 기본 제공 Tool과 겹치면 안 되는 이름 (ToolService가 최종 확인) */
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{2,48}$/;

const primitiveSchema = z.object({
  type: z.enum(["string", "number", "integer", "boolean"]),
  description: z.string().max(500).optional(),
  enum: z.array(z.union([z.string(), z.number()])).min(1).max(50).optional(),
  minLength: z.number().int().min(0).optional(),
  maxLength: z.number().int().min(1).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
});

const propertySchema = z.union([
  primitiveSchema,
  z.object({
    type: z.literal("array"),
    description: z.string().max(500).optional(),
    items: primitiveSchema,
    maxItems: z.number().int().min(1).max(1_000).optional(),
  }),
]);
export type PluginProperty = z.infer<typeof propertySchema>;

export const pluginParametersSchema = z.object({
  type: z.literal("object"),
  properties: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,40}$/, "인자 이름은 영문·숫자·_만 쓸 수 있습니다."), propertySchema).default({}),
  required: z.array(z.string()).default([]),
});

const commandSchema = z.object({
  runtime: z.enum(["node", "exe"]),
  /** 플러그인 폴더 기준 상대 경로 */
  entry: z
    .string()
    .min(1)
    .refine((v) => !v.includes("..") && !/^[a-zA-Z]:|^[\\/]/.test(v), "entry는 플러그인 폴더 안의 상대 경로여야 합니다."),
  /** 추가 명령줄 인자 ("{{필드}}"는 인자 값으로 치환) */
  args: z.array(z.string().max(500)).max(30).default([]),
  timeoutSec: z.number().int().min(1).max(600).optional(),
});

const httpSchema = z.object({
  url: z.string().url().refine((v) => /^https?:\/\//.test(v), "http(s) 주소만 쓸 수 있습니다."),
  method: z.enum(["GET", "POST"]).default("POST"),
  timeoutSec: z.number().int().min(1).max(600).optional(),
});

const toolBase = {
  name: z.string().regex(TOOL_NAME_PATTERN, "Tool 이름은 영문 소문자로 시작하는 snake_case(3~49자)여야 합니다."),
  description: z.string().min(10, "설명은 10자 이상 써 주세요(모델이 언제 쓸지 판단하는 근거).").max(1_000),
  parameters: pluginParametersSchema.prefault({ type: "object" }),
  riskLevel: z.enum(["safe", "moderate", "dangerous"]).default("moderate"),
  modes: z.array(z.enum(["general", "docs", "code", "data"])).min(1).default(["general"]),
};

export const pluginToolSchema = z.discriminatedUnion("type", [
  z.object({ ...toolBase, type: z.literal("command"), command: commandSchema }),
  z.object({ ...toolBase, type: z.literal("http"), http: httpSchema }),
]);
export type PluginToolSpec = z.infer<typeof pluginToolSchema>;

export const pluginManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/, "id는 영문 소문자·숫자·-로 2~41자여야 합니다."),
  name: z.string().min(1).max(100),
  version: z.string().min(1).max(30),
  description: z.string().max(1_000).default(""),
  author: z.string().max(100).optional(),
  tools: z.array(pluginToolSchema).min(1).max(20),
});
export type PluginManifest = z.infer<typeof pluginManifestSchema>;

/** 속성 정의 1개 → Zod 스키마 */
function propertyToZod(property: PluginProperty): z.ZodType {
  if (property.type === "array") {
    let array = z.array(propertyToZod(property.items));
    if (property.maxItems) array = array.max(property.maxItems);
    return property.description ? array.describe(property.description) : array;
  }
  let schema: z.ZodType;
  if (property.enum) {
    const values = property.enum.map(String);
    schema = z.enum(values as [string, ...string[]]);
  } else if (property.type === "string") {
    let s = z.string();
    if (property.minLength !== undefined) s = s.min(property.minLength);
    if (property.maxLength !== undefined) s = s.max(property.maxLength);
    schema = s;
  } else if (property.type === "boolean") {
    schema = z.boolean();
  } else {
    let n = property.type === "integer" ? z.number().int() : z.number();
    if (property.minimum !== undefined) n = n.min(property.minimum);
    if (property.maximum !== undefined) n = n.max(property.maximum);
    schema = n;
  }
  if (property.description) schema = schema.describe(property.description);
  return schema;
}

/**
 * 매니페스트의 parameters(JSON Schema 일부) → Zod 객체 스키마
 * 같은 스키마로 인자를 검증하고, ToolService가 다시 JSON Schema로 바꿔 모델에게 보낸다.
 */
export function parametersToZod(parameters: z.infer<typeof pluginParametersSchema>): z.ZodType {
  const shape: Record<string, z.ZodType> = {};
  for (const [key, property] of Object.entries(parameters.properties)) {
    let schema = propertyToZod(property);
    if (!parameters.required.includes(key)) {
      schema = "default" in property && property.default !== undefined ? schema.default(property.default) : schema.optional();
    }
    shape[key] = schema;
  }
  // 정의하지 않은 인자는 거부한다(플러그인에 예상 못 한 값이 들어가지 않게).
  return z.strictObject(shape);
}

/** "{{필드}}" 치환 (값이 객체·배열이면 JSON 문자열) */
export function renderArgs(templates: string[], input: Record<string, unknown>): string[] {
  return templates.map((template) =>
    template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, key: string) => {
      const value = input[key];
      if (value === undefined || value === null) return "";
      return typeof value === "object" ? JSON.stringify(value) : String(value);
    }),
  );
}
