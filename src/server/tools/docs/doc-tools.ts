/**
 * 문서 Tool: list_collections, search_documents, get_document_section (설계서 §8.3)
 * =============================================================================
 * 문서 질의응답(RAG)용 읽기 전용(safe) Tool. IDE·MCP에도 노출된다.
 *
 * search_documents 결과의 [번호]는 실행 안에서 고유하다(CitationRegistry).
 * 모델은 답변의 각 사실 뒤에 이 번호를 붙이고, 서버는 답변 후 번호가 실제 검색 결과에 있었는지 검증한다.
 */
import { z } from "zod";
import { ToolError } from "../tool-error";
import { defineTool, type ToolContext } from "../types";
import type { ChunkRecord } from "../../repositories/document-repository";

/** 페이지 표시 (1쪽 / 3~4쪽) */
const pageLabel = (from: number, to: number) => (from === to ? `${from}쪽` : `${from}~${to}쪽`);

/** 청크 1개를 모델이 읽을 형식으로 */
function formatChunk(n: number, chunk: ChunkRecord, maxChars: number): string {
  const ocr = chunk.ocr ? ` · OCR${chunk.ocrConfidence !== null ? ` 신뢰도 ${Math.round(chunk.ocrConfidence)}%` : ""}` : "";
  const body = chunk.text.length > maxChars ? `${chunk.text.slice(0, maxChars)}…` : chunk.text;
  return [
    `[${n}] ${chunk.documentName} (${chunk.collectionName}) · ${pageLabel(chunk.pageFrom, chunk.pageTo)}${ocr} · chunkId ${chunk.id}`,
    chunk.heading ? `제목: ${chunk.heading}` : null,
    body,
  ]
    .filter(Boolean)
    .join("\n");
}

/** 컬렉션 이름 또는 ID → 컬렉션 ID 목록 (요청 범위 안에서만) */
function resolveCollectionFilter(names: string[] | undefined, context: ToolContext): string[] | null {
  const allowed = context.services.search.resolveCollections(context.collectionIds, context.user);
  if (!names || names.length === 0) return allowed;
  const collections = context.services.documents.listCollections(context.user).filter((c) => allowed.includes(c.id));
  const matched = collections.filter((c) => names.some((n) => n === c.id || n.toLowerCase() === c.name.toLowerCase()));
  if (matched.length === 0) {
    throw new ToolError(
      "NOT_FOUND",
      `컬렉션을 찾을 수 없습니다: ${names.join(", ")}. 사용 가능: ${collections.map((c) => c.name).join(", ") || "(없음)"}`,
    );
  }
  return matched.map((c) => c.id);
}

// -----------------------------------------------------------------------------
// list_collections
// -----------------------------------------------------------------------------

export const listCollectionsTool = defineTool({
  name: "list_collections",
  description: "검색할 수 있는 문서 컬렉션(문서 묶음) 목록과 문서 수를 보여 준다. 어떤 문서가 있는지 모를 때 사용한다.",
  riskLevel: "safe",
  inputSchema: z.object({}),
  async execute(_input, context) {
    const allowed = context.services.search.resolveCollections(context.collectionIds, context.user);
    const collections = context.services.documents.listCollections(context.user).filter((c) => allowed.includes(c.id));
    if (collections.length === 0) return "등록된 문서 컬렉션이 없습니다. 문서 화면에서 문서를 먼저 올려야 합니다.";
    return collections
      .map((c) => `- ${c.name}: 문서 ${c.documentCount}개${c.description ? ` – ${c.description}` : ""}`)
      .join("\n");
  },
});

// -----------------------------------------------------------------------------
// search_documents
// -----------------------------------------------------------------------------

export const searchDocumentsTool = defineTool({
  name: "search_documents",
  description:
    "사내 문서에서 질문과 관련된 내용을 찾는다(키워드+의미 검색). 결과의 [번호]를 답변 문장 끝에 출처로 붙인다. 검색어는 핵심 명사 위주로 짧게 쓰고, 결과가 부족하면 다른 표현으로 다시 검색한다.",
  riskLevel: "safe",
  /**
   * 첫 검색 때 임베딩 서버가 꺼져 있으면 여기서 기동(최대 runtime.loadTimeoutSec)한 뒤
   * 임베딩 요청(최대 embedding.requestTimeoutSec)을 보낸다. 기본 Tool 타임아웃(30초)으로는
   * 기동 도중에 끊겨 첫 검색이 항상 실패할 수 있으므로, 두 시간을 합친 만큼 기다린다.
   */
  timeoutSec: (config) => {
    if (!config.embedding.enabled) return config.tools.timeoutSec;
    const coldStartSec = (config.embedding.manageProcess ? config.runtime.loadTimeoutSec : 0) + config.embedding.requestTimeoutSec;
    return Math.max(config.tools.timeoutSec, coldStartSec);
  },
  inputSchema: z.object({
    query: z.string().min(1).max(500).describe("검색어. 예: 연차 이월 기준"),
    collections: z.array(z.string()).max(10).optional().describe("검색할 컬렉션 이름 (생략하면 전체)"),
    topK: z.number().int().min(1).max(10).optional().describe("결과 수 (기본 5)"),
  }),
  async execute({ query, collections, topK }, context) {
    const collectionIds = resolveCollectionFilter(collections, context);
    const result = await context.services.search.search(query, {
      collectionIds,
      ...(topK !== undefined ? { topK } : {}),
      signal: context.signal,
      user: context.user,
    });
    const notes = result.warnings.map((w) => `※ ${w}`).join("\n");
    if (result.hits.length === 0) {
      return `'${query}'와 관련된 문서 내용을 찾지 못했습니다. 다른 표현으로 다시 검색하거나, 문서에 없다고 답하세요.${notes ? `\n${notes}` : ""}`;
    }
    const maxChars = context.config.rag.maxCharsPerChunk;
    const blocks = result.hits.map((hit) => formatChunk(context.citations.register(hit.chunk).n, hit.chunk, maxChars));
    return [`검색 결과 ${result.hits.length}건 (검색어: ${query})`, ...blocks, notes].filter(Boolean).join("\n---\n");
  },
});

// -----------------------------------------------------------------------------
// get_document_section
// -----------------------------------------------------------------------------

export const getDocumentSectionTool = defineTool({
  name: "get_document_section",
  description:
    "검색 결과 청크의 앞뒤 내용을 더 읽는다. 검색 결과가 문장 중간에서 끊겼거나 표·조항의 나머지가 필요할 때 [번호] 또는 chunkId로 지정한다.",
  riskLevel: "safe",
  inputSchema: z
    .object({
      ref: z.number().int().min(1).optional().describe("검색 결과의 [번호]"),
      chunkId: z.number().int().min(1).optional().describe("검색 결과의 chunkId (IDE·MCP에서 사용)"),
      radius: z.number().int().min(1).max(3).default(1).describe("앞뒤로 더 읽을 청크 수"),
    })
    .refine((v) => v.ref !== undefined || v.chunkId !== undefined, { message: "ref 또는 chunkId 중 하나가 필요합니다." }),
  async execute({ ref, chunkId, radius }, context) {
    const id = ref !== undefined ? context.citations.get(ref)?.chunkId : chunkId;
    if (id === undefined) {
      throw new ToolError("NOT_FOUND", `[${ref}]번 검색 결과가 없습니다. search_documents 결과의 번호를 사용하세요.`);
    }
    const repository = context.services.documents;
    const [center] = repository.getChunksForTools([id]);
    const allowed = context.services.search.resolveCollections(context.collectionIds, context.user);
    if (!center || !allowed.includes(center.collectionId)) throw new ToolError("NOT_FOUND", "해당 청크를 찾을 수 없습니다.");

    const neighbors = repository.getNeighborChunksForTools(center.documentId, center.chunkIndex, radius);
    const maxChars = context.config.rag.maxCharsPerChunk;
    return neighbors
      .map((chunk) => formatChunk(context.citations.register(chunk).n, chunk, maxChars))
      .join("\n---\n");
  },
});
