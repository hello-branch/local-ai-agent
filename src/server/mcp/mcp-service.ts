/**
 * McpService – MCP(Model Context Protocol) 서버 (설계서 §11.2 ③)
 * =============================================================================
 * IDE의 Agent(Continue, Cline 등)가 이 앱의 읽기 전용 Tool(문서 검색·데이터 질의)을 직접 호출하게 한다.
 *
 * 구현 방식: Streamable HTTP의 "상태 없는(stateless) JSON 응답" 모드
 *   - 클라이언트가 POST /mcp 로 JSON-RPC 2.0 메시지를 보내면 application/json으로 바로 응답한다.
 *   - 서버 → 클라이언트 알림(SSE 스트림)이 필요 없는 Tool 제공 용도이므로 세션·SSE를 쓰지 않는다.
 *   - 외부 SDK 없이 필요한 메서드만 구현해 의존성과 폐쇄망 반입 부담을 줄였다.
 *
 * 지원 메서드
 *   initialize                 → 서버 정보·기능(tools) 협상
 *   notifications/initialized  → 알림(응답 없음)
 *   ping                       → {}
 *   tools/list                 → MCP_TOOLS 목록 (이름·설명·입력 JSON Schema)
 *   tools/call                 → ToolService로 실행 (channel = "mcp", safe Tool만)
 *
 * 보안: 인증·요청 수 제한은 게이트웨이와 같은 API 키 설정을 쓴다(Controller에서 처리).
 *   - 배치(JSON-RPC 배열)는 mcp.maxBatchSize개(기본 20)까지만 받는다.
 *   - HTTP 요청 단위 제한만으로는 배치 1건에 tools/call을 수백 개 넣어 우회할 수 있으므로,
 *     tools/call은 호출마다 따로 요청 수 제한(gateway.maxRequestsPerMinute)을 적용한다.
 */
import type { AuthUser } from "@/shared/schemas/auth";
import { CitationRegistry } from "../agent/citation-registry";
import { RateLimiter } from "../gateway/rate-limiter";
import { SYSTEM_ADMIN } from "../workspace";
import { MCP_TOOLS } from "../tools/registry";
import { toModelJsonSchema, type ToolService } from "../services/tool-service";
import type { ConfigService } from "../services/config-service";

/** 이 서버가 지원하는 MCP 프로토콜 버전 (클라이언트가 요청한 버전이 목록에 있으면 그대로 사용) */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/**
 * 배치 1건에 넣을 수 있는 메시지 수 상한의 "기본값" (실제 값은 설정 mcp.maxBatchSize)
 * IDE 클라이언트는 보통 배치를 쓰지 않거나 몇 개만 묶으므로 20개면 충분하다.
 * 너무 크게 잡으면 HTTP 요청 단위 제한의 의미가 약해지므로 설정 스키마에서 상한(200)을 둔다.
 * (기존 테스트·호출부 호환을 위해 이름을 유지한다. 실행 시 판단에는 McpService.maxBatchSize()를 쓴다)
 */
export const MAX_BATCH_SIZE = 20;

/** JSON-RPC 메시지 (요청·알림) */
interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

/** JSON-RPC 응답 */
export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: string | number | null; result: unknown }
  | { jsonrpc: "2.0"; id: string | number | null; error: { code: number; message: string; data?: unknown } };

/** JSON-RPC 표준 오류 코드 */
const ERRORS = {
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  /** 구현 정의 서버 오류 영역(-32000~-32099): 요청 수 제한 초과 */
  RATE_LIMITED: -32029,
} as const;

/** handle() 옵션 */
export interface McpHandleOptions {
  /**
   * tools/call 요청 수 제한 키 (API 키 ID 또는 IP). 없으면 호출별 제한을 하지 않는다(내부 호출·테스트).
   * Controller가 HTTP 요청 단위로 이미 1회 센 것과 별도로, tools/call 1건마다 1회씩 센다.
   */
  rateKey?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export class McpService {
  /** tools/call 호출 단위 요청 수 제한 (게이트웨이의 HTTP 요청 단위 제한과 별도 버킷) */
  private readonly toolCallLimiter: RateLimiter;

  constructor(
    private readonly configService: ConfigService,
    private readonly toolService: ToolService,
    now: () => number = Date.now,
  ) {
    this.toolCallLimiter = new RateLimiter(now);
  }

  /** MCP로 노출하는 Tool (설정·조건으로 거름) */
  private tools() {
    return this.toolService.filterTools(MCP_TOOLS, "mcp");
  }

  /**
   * 메시지 1개 또는 배열(배치) 처리
   * @returns 응답 목록 (알림만 있으면 빈 배열 → Controller가 202 응답)
   */
  async handle(
    payload: unknown,
    signal: AbortSignal,
    user: AuthUser = SYSTEM_ADMIN,
    options: McpHandleOptions = {},
  ): Promise<JsonRpcResponse[]> {
    if (Array.isArray(payload)) {
      // JSON-RPC 2.0: 빈 배치는 Invalid Request 하나로 응답
      if (payload.length === 0) {
        return [{ jsonrpc: "2.0", id: null, error: { code: ERRORS.INVALID_REQUEST, message: "빈 배치입니다." } }];
      }
      // 너무 큰 배치는 하나도 실행하지 않고 거부한다.
      const maxBatchSize = this.maxBatchSize();
      if (payload.length > maxBatchSize) {
        return [
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: ERRORS.INVALID_REQUEST, message: `배치에는 최대 ${maxBatchSize}개 메시지만 넣을 수 있습니다(받은 수: ${payload.length}).` },
          },
        ];
      }
    }
    const messages = Array.isArray(payload) ? payload : [payload];
    const responses: JsonRpcResponse[] = [];
    for (const message of messages) {
      const response = await this.handleOne(message, signal, user, options);
      if (response) responses.push(response);
    }
    return responses;
  }

  private async handleOne(raw: unknown, signal: AbortSignal, user: AuthUser, options: McpHandleOptions): Promise<JsonRpcResponse | null> {
    if (!isRecord(raw)) {
      return { jsonrpc: "2.0", id: null, error: { code: ERRORS.INVALID_REQUEST, message: "JSON-RPC 객체가 아닙니다." } };
    }
    const message = raw as JsonRpcMessage;
    const id = message.id ?? null;
    // id가 없으면 알림(notification) → 응답하지 않는다. method가 없으면 클라이언트의 응답 메시지 → 무시
    const isNotification = message.id === undefined;
    if (typeof message.method !== "string") return null;

    const ok = (result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
    const fail = (code: number, text: string): JsonRpcResponse => ({ jsonrpc: "2.0", id, error: { code, message: text } });

    try {
      switch (message.method) {
        case "initialize": {
          const requested = isRecord(message.params) ? message.params.protocolVersion : undefined;
          const version =
            typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
              ? requested
              : SUPPORTED_PROTOCOL_VERSIONS[0];
          return ok({
            protocolVersion: version,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "local-ai-agent", version: "0.2.0" },
            instructions:
              "사내 문서 검색(search_documents)과 데이터 파일 질의(describe_data, query_data)를 제공한다. 문서 내용을 인용할 때는 결과의 문서명과 쪽수를 함께 밝힌다.",
          });
        }
        case "ping":
          return isNotification ? null : ok({});
        case "tools/list":
          return ok({
            tools: this.tools().map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: toModelJsonSchema(tool.inputSchema),
              annotations: { readOnlyHint: true },
            })),
          });
        case "tools/call": {
          const params = message.params;
          if (!isRecord(params) || typeof params.name !== "string") {
            return fail(ERRORS.INVALID_PARAMS, "params.name이 필요합니다.");
          }
          const toolName = params.name;
          // 호출 1건마다 요청 수 제한 (배치로 여러 건을 묶어도 각각 센다)
          if (options.rateKey) {
            const verdict = this.toolCallLimiter.hit(options.rateKey, this.configService.get().gateway.maxRequestsPerMinute);
            if (!verdict.allowed) {
              return {
                jsonrpc: "2.0",
                id,
                error: {
                  code: ERRORS.RATE_LIMITED,
                  message: `요청이 너무 많습니다. ${verdict.retryAfterSec}초 뒤에 다시 시도하세요.`,
                  data: { retryAfterSec: verdict.retryAfterSec },
                },
              };
            }
          }
          const tools = this.tools();
          if (!tools.some((t) => t.name === toolName)) {
            return fail(ERRORS.INVALID_PARAMS, `알 수 없는 도구입니다: ${toolName}`);
          }
          // MCP 호출은 실행 단위가 없으므로 호출마다 인용 번호를 새로 매긴다. (chunkId로 이어 읽기 가능)
          const result = await this.toolService.execute(tools, toolName, params.arguments ?? {}, {
            signal,
            channel: "mcp",
            // [Phase 3] API 키 사용자의 권한으로 실행 (컬렉션·작업 폴더 범위)
            user,
            collectionIds: null,
            citations: new CitationRegistry(),
          });
          // Tool 실행 실패는 JSON-RPC 오류가 아니라 isError 결과로 돌려준다(MCP 규약: 모델이 읽고 고치도록).
          return ok({ content: [{ type: "text", text: result.output }], isError: !result.ok });
        }
        default:
          if (message.method.startsWith("notifications/")) return null;
          return isNotification ? null : fail(ERRORS.METHOD_NOT_FOUND, `지원하지 않는 메서드입니다: ${message.method}`);
      }
    } catch (error) {
      return fail(ERRORS.INTERNAL, error instanceof Error ? error.message : String(error));
    }
  }

  /** 메시지(또는 배치) 안의 tools/call 수 (사용량 기록용) */
  static countToolCalls(payload: unknown): number {
    const messages = Array.isArray(payload) ? payload : [payload];
    return messages.filter((m) => isRecord(m) && m.method === "tools/call").length;
  }

  /** 배치 최대 메시지 수 (설정 mcp.maxBatchSize – 파일 변경이 다음 요청부터 반영되도록 매번 읽는다) */
  maxBatchSize(): number {
    return this.configService.get().mcp.maxBatchSize;
  }

  /** 배치가 상한을 넘어 통째로 거부되는지 (Controller의 사용량 기록·응답 형태 판단용) */
  isOversizedBatch(payload: unknown): boolean {
    return Array.isArray(payload) && payload.length > this.maxBatchSize();
  }

  /** MCP 사용 여부 */
  isEnabled(): boolean {
    return this.configService.get().mcp.enabled;
  }
}
