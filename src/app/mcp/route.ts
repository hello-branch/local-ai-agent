/**
 * /mcp – MCP 서버 엔드포인트 (Streamable HTTP, 상태 없는 JSON 응답 모드)
 * =============================================================================
 * IDE 설정 예 (Continue):
 *   mcpServers:
 *     - name: 사내 문서
 *       type: streamable-http
 *       url: http://127.0.0.1:3000/mcp
 *
 * POST   : JSON-RPC 요청 → 200 application/json (알림만 있으면 202, 본문 없음)
 * GET    : 서버 → 클라이언트 SSE 스트림은 제공하지 않으므로 405
 * DELETE : 세션을 쓰지 않으므로 405
 *
 * 보안
 *   - 인증·요청 수 제한: 게이트웨이와 같은 API 키 설정(gateway.requireApiKey, apiKeySha256)
 *     HTTP 요청 단위 제한에 더해, 배치 안의 tools/call도 1건마다 따로 센다(McpService).
 *     배치는 최대 mcp.maxBatchSize개(기본 20). 사용량도 tools/call 1건마다 기록한다.
 *   - Origin 검사: 브라우저에서 악성 웹페이지가 로컬 MCP 서버를 호출하는 공격(DNS 리바인딩)을 막기 위해
 *     Origin 헤더가 있으면 localhost/127.0.0.1만 허용한다. (IDE 확장은 보통 Origin을 보내지 않음)
 */
import { getContainer } from "@/server/container";
import { AppError } from "@/server/errors";
import { clientKeyOf } from "@/server/http/client-key";
import { openAiErrorResponse } from "@/server/http/openai-error";
import { McpService } from "@/server/mcp/mcp-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Origin 헤더 검사 (없으면 통과) */
function checkOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  if (!origin) return;
  try {
    const host = new URL(origin).hostname;
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return;
  } catch {
    // 잘못된 Origin
  }
  throw new AppError("UNAUTHORIZED", `허용되지 않은 Origin입니다: ${origin}`);
}

export async function POST(request: Request): Promise<Response> {
  try {
    const { gatewayService, mcpService } = getContainer();
    if (!mcpService.isEnabled()) throw new AppError("NOT_FOUND", "MCP 서버가 꺼져 있습니다(mcp.enabled=false).");
    checkOrigin(request);
    // [Phase 3] API 키 → 사용자, mcp:read 권한 확인
    const principal = gatewayService.authorize(request.headers.get("authorization"), clientKeyOf(request));
    gatewayService.requireScope(principal, "mcp:read");
    const startedAt = Date.now();

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      // JSON 파싱 오류는 JSON-RPC 표준 오류(-32700)로 응답
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON 파싱 오류" } }, { status: 400 });
    }

    // 요청 수 제한 키: API 키가 있으면 키 기준, 없으면(단일 모드 키 생략) IP 기준
    const rateKey = principal.apiKeyId ? `key:${principal.apiKeyId}` : `ip:${principal.ip}`;
    const responses = await mcpService.handle(payload, request.signal, principal.user, { rateKey });
    // 사용량: tools/call 1건마다 1회 (호출이 없거나 배치가 거부되면 요청 1회로 기록)
    const oversized = mcpService.isOversizedBatch(payload);
    const records = oversized ? 1 : Math.max(1, McpService.countToolCalls(payload));
    const durationMs = Date.now() - startedAt;
    for (let i = 0; i < records; i += 1) {
      gatewayService.record(principal, {
        endpoint: "/mcp",
        requestedModel: null,
        actualModel: null,
        promptTokens: 0,
        completionTokens: 0,
        durationMs,
        status: 200,
      });
    }
    if (responses.length === 0) return new Response(null, { status: 202 });
    // 배치가 통째로 거부되면 JSON-RPC 규약대로 단일 오류 객체로 응답한다.
    return Response.json(Array.isArray(payload) && !oversized && payload.length > 0 ? responses : responses[0]);
  } catch (error) {
    return openAiErrorResponse(error);
  }
}

export async function GET(): Promise<Response> {
  return new Response("이 MCP 서버는 SSE 스트림을 제공하지 않습니다. POST를 사용하세요.", {
    status: 405,
    headers: { Allow: "POST" },
  });
}

export async function DELETE(): Promise<Response> {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}
