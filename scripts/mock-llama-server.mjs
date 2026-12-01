/**
 * 모의 llama-server (개발·테스트용)
 * =============================================================================
 * 실제 모델(GGUF)과 llama.cpp 바이너리 없이도 앱 전체 흐름(Agent 루프, Tool 실행, SSE, 게이트웨이)을
 * 확인할 수 있도록 llama-server의 OpenAI 호환 API를 흉내 낸다.
 *
 * 실행:  npm run mock:llama            (기본 포트 8081)
 *        node scripts/mock-llama-server.mjs --port 8090
 * 앱 설정: config/agent.config.jsonc 에서
 *        "runtime": { "manageProcess": false, "externalBaseUrl": "http://127.0.0.1:8081" }
 *
 * 응답 규칙 (정해진 각본)
 *   - 요청에 tools가 있고, 마지막 사용자 질문 이후 Tool 결과가 없으면 → Tool 호출을 만든다.
 *       [Phase 2] search_documents가 있으면(문서 모드) → 질문으로 문서 검색 → 결과를 [1]로 인용해 답변
 *       [Phase 2] 질문에 "파일로 저장"이 있고 write_file이 있으면 → write_file (승인 흐름 확인용)
 *       질문에 .csv가 있으면 describe_data → (결과 받은 뒤) query_data
 *       질문에 숫자·%가 있으면 calculator
 *       그 밖에는 get_current_time
 *   - Tool 결과를 받았으면 → 결과를 인용한 최종 답변
 *   - response_format(json_schema)이 있으면 같은 내용을 {"type":"tool_call"|"final",...} JSON으로 응답
 *   - 스트리밍(stream: true)이면 몇 글자씩 나눠 보내고, 마지막 청크에 usage·timings를 넣는다.
 *
 * [Phase 2] POST /v1/embeddings: 글자 3-gram 해시로 만든 128차원 벡터 (비슷한 문장 → 비슷한 벡터)
 * [Phase 4] POST /infill: 코드 자동완성(FIM) 흉내 – 커서 앞이 "return "으로 끝나면 "a + b;", 아니면 주석 한 줄
 * [Phase 4] 이미지(image_url)가 들어간 요청: VLM 보정 흉내 – 고정된 판독 결과 텍스트
 * [Phase 4] 컨텍스트 요약 요청(JSON Schema에 conversation): 요약 JSON
 *
 * 환경변수 MOCK_DELAY_MS: 스트리밍 청크 사이 지연(ms, 기본 15) – 중지 버튼 동작 확인용으로 늘릴 수 있다.
 */
import http from "node:http";

const portArgIndex = process.argv.indexOf("--port");
const PORT = Number(portArgIndex > -1 ? process.argv[portArgIndex + 1] : process.env.MOCK_PORT ?? 8081);
const DELAY_MS = Number(process.env.MOCK_DELAY_MS ?? 15);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 마지막 사용자 질문과 그 이후 Tool 결과 목록 추출 */
function analyzeConversation(messages) {
  let lastUserIndex = -1;
  messages.forEach((m, i) => {
    // JSON 모드에서는 Tool 결과가 user 메시지(<tool_result>)로 오므로 구분한다.
    if (m.role === "user" && !String(m.content).includes("<tool_result")) lastUserIndex = i;
  });
  const question = lastUserIndex >= 0 ? String(messages[lastUserIndex].content) : "";
  const after = messages.slice(lastUserIndex + 1);
  const toolResults = after
    .filter((m) => m.role === "tool" || (m.role === "user" && String(m.content).includes("<tool_result")))
    .map((m) => String(m.content));
  const calledTools = after
    .flatMap((m) => {
      if (m.role === "assistant" && Array.isArray(m.tool_calls)) return m.tool_calls.map((c) => c.function.name);
      if (m.role === "assistant" && typeof m.content === "string" && m.content.includes('"tool_call"')) {
        try {
          return [JSON.parse(m.content).name];
        } catch {
          return [];
        }
      }
      return [];
    });
  return { question, toolResults, calledTools };
}

/** 사용할 수 있는 Tool 이름 목록 (네이티브: tools / JSON 모드: 스키마의 anyOf) */
function availableTools(body) {
  if (Array.isArray(body.tools)) return body.tools.map((t) => t.function.name);
  const anyOf = body.response_format?.json_schema?.schema?.anyOf;
  if (Array.isArray(anyOf)) {
    return anyOf.map((v) => v.properties?.name?.const).filter(Boolean);
  }
  return [];
}

/** 각본에 따라 다음 행동 결정 */
function decide(body) {
  const tools = availableTools(body);
  const { question, toolResults, calledTools } = analyzeConversation(body.messages ?? []);

  if (tools.length > 0) {
    if (tools.includes("search_documents") && !calledTools.includes("search_documents")) {
      return { tool: "search_documents", args: { query: question.slice(0, 100) } };
    }
    if (tools.includes("search_documents") && toolResults.length > 0) {
      const found = /\[1\]/.test(toolResults.at(-1));
      return {
        text: found
          ? `[모의 응답] 문서에서 찾은 내용입니다 [1].\n\n${toolResults.at(-1).split("\n").slice(1, 4).join("\n")}`
          : "[모의 응답] 문서에서 찾을 수 없습니다.",
      };
    }
    if (/파일로 저장/.test(question) && tools.includes("write_file") && !calledTools.includes("write_file")) {
      return {
        tool: "write_file",
        args: { path: "reports/mock-report.md", content: "# 모의 보고서\n\n승인 흐름 확인용 파일입니다.\n", reason: "사용자 요청" },
      };
    }
    const csv = question.match(/[\w/.-]+\.csv/)?.[0];
    if (csv && tools.includes("describe_data") && !calledTools.includes("describe_data")) {
      return { tool: "describe_data", args: { path: csv } };
    }
    if (csv && tools.includes("query_data") && !calledTools.includes("query_data")) {
      return {
        tool: "query_data",
        args: {
          files: [{ alias: "sales", path: csv }],
          sql: 'SELECT "지역", sum("매출액") AS "매출합계" FROM sales GROUP BY 1 ORDER BY 2 DESC',
        },
      };
    }
    if (toolResults.length === 0) {
      const expression = question.match(/[\d,.]+\s*원?의\s*([\d.]+)\s*%/);
      if (expression && tools.includes("calculator")) {
        const base = expression[0].match(/[\d,.]+/)[0].replace(/,/g, "");
        return { tool: "calculator", args: { expression: `${base} * ${expression[1]} / 100` } };
      }
      if (tools.includes("get_current_time")) return { tool: "get_current_time", args: {} };
    }
  }

  const text =
    toolResults.length > 0
      ? `[모의 응답] 도구 결과 ${toolResults.length}건을 확인했습니다.\n\n${toolResults.at(-1).slice(0, 600)}`
      : `[모의 응답] 질문을 받았습니다: "${question.slice(0, 100)}"`;
  return { text };
}

/** OpenAI 형식 청크 생성 */
const chunk = (delta, finishReason = null, extra = {}) => ({
  id: "chatcmpl-mock",
  object: "chat.completion.chunk",
  created: Math.floor(Date.now() / 1000),
  model: "mock",
  choices: [{ index: 0, delta, finish_reason: finishReason }],
  ...extra,
});

async function handleChat(req, res, body) {
  // [Phase 4] VLM 보정 요청: 메시지에 이미지가 있으면 판독 결과를 바로 돌려준다.
  const hasImage = (body.messages ?? []).some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"));
  if (hasImage) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "모의 VLM 판독 결과 텍스트" }, finish_reason: "stop" }] }));
    return;
  }
  // [Phase 4] 컨텍스트 요약 요청: 요약 JSON
  const schemaText = JSON.stringify(body.response_format?.json_schema ?? {});
  if (schemaText.includes('"conversation"')) {
    const refs = [...schemaText.matchAll(/"(R\d+)"/g)].map((m) => m[1]);
    const content = JSON.stringify({
      conversation: "모의 요약: 이전 대화에서 사용자가 질문하고 Agent가 답했습니다.",
      results: [...new Set(refs)].map((ref) => ({ ref, summary: `모의 요약 ${ref}` })),
    });
    const usage = { prompt_tokens: 100, completion_tokens: 30 };
    if (body.stream) {
      // Agent는 스트리밍으로 요청하므로 SSE 한 덩어리 + [DONE]으로 보낸다.
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage }));
    return;
  }
  const decision = decide(body);
  const jsonMode = body.response_format?.type === "json_schema";
  const promptTokens = Math.ceil(JSON.stringify(body.messages).length / 3);
  const callId = `call_mock_${Date.now()}`;

  // JSON 모드: 결정을 JSON 텍스트로
  let content = "";
  let toolCalls = [];
  if (jsonMode) {
    content = JSON.stringify(
      decision.tool ? { type: "tool_call", name: decision.tool, arguments: decision.args } : { type: "final", content: decision.text },
    );
  } else if (decision.tool) {
    toolCalls = [{ id: callId, type: "function", function: { name: decision.tool, arguments: JSON.stringify(decision.args) } }];
  } else {
    content = decision.text;
  }
  const completionTokens = Math.ceil((content.length + JSON.stringify(toolCalls).length) / 3);
  const usage = { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
  const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";

  if (!body.stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-mock",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "mock",
        choices: [
          { index: 0, message: { role: "assistant", content: content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: finishReason },
        ],
        usage,
      }),
    );
    return;
  }

  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  let closed = false;
  req.on("close", () => {
    closed = true; // 클라이언트 중지 → 생성 중단
  });
  const send = (data) => res.write(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);

  send(chunk({ role: "assistant", content: "" }));
  for (let i = 0; i < content.length && !closed; i += 4) {
    send(chunk({ content: content.slice(i, i + 4) }));
    await sleep(DELAY_MS);
  }
  if (toolCalls.length > 0 && !closed) {
    const call = toolCalls[0];
    // 실제 llama-server처럼 이름과 인자를 조각으로 나눠 보낸다.
    send(chunk({ tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.function.name, arguments: "" } }] }));
    const args = call.function.arguments;
    for (let i = 0; i < args.length && !closed; i += 10) {
      send(chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 10) } }] }));
      await sleep(DELAY_MS);
    }
  }
  if (closed) return;
  send(chunk({}, finishReason, { usage, timings: { predicted_per_second: 42.5 } }));
  send("[DONE]");
  res.end();
}

/** 글자 3-gram 해시 임베딩 (128차원, 정규화) */
function embed(text) {
  const vector = new Array(128).fill(0);
  const clean = String(text).replace(/\s+/g, " ").toLowerCase();
  for (let i = 0; i + 3 <= clean.length; i += 1) {
    let hash = 0;
    for (const ch of clean.slice(i, i + 3)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
    vector[hash % 128] += 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0)) || 1;
  return vector.map((v) => v / norm);
}

const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/v1/embeddings") {
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: inputs.map((text, index) => ({ object: "embedding", index, embedding: embed(text) })) }));
    return;
  }
  // [Phase 4] 코드 자동완성 (llama-server /infill 흉내)
  if (req.method === "POST" && req.url === "/infill") {
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    const prefix = String(body.input_prefix ?? "");
    const content = /return\s*$/.test(prefix) ? "a + b;" : "// 모의 자동완성";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ content, tokens_predicted: 3, tokens_evaluated: Math.ceil(prefix.length / 3), stop_type: "eos" }));
    return;
  }
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    let raw = "";
    for await (const part of req) raw += part;
    try {
      await handleChat(req, res, JSON.parse(raw));
    } catch (error) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(error), type: "invalid_request_error" } }));
    }
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message: "not found" } }));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[mock-llama-server] http://127.0.0.1:${PORT} 에서 대기 중 (청크 지연 ${DELAY_MS}ms)`);
});
