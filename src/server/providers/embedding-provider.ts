/**
 * EmbeddingProvider – 임베딩(문장 → 벡터) 엔진 추상화
 * =============================================================================
 * 문서 청크와 검색어를 같은 공간의 벡터로 바꿔, 뜻이 비슷한 문장을 찾을 수 있게 한다.
 *
 * - LlamaCppEmbeddingProvider : llama-server --embedding 의 OpenAI 호환 /v1/embeddings 호출
 * - 테스트에서는 결정적(deterministic) 가짜 구현을 쓴다.
 */
import { AppError, errorMessage, isAbortError } from "../errors";
import { llamaRequestHeaders, type ApiKeyGetter } from "./llm-provider";

export interface EmbeddingProvider {
  /** 텍스트 목록 → 벡터 목록 (입력 순서 유지) */
  embed(texts: string[], signal: AbortSignal): Promise<Float32Array[]>;
}

/** 벡터를 길이 1로 정규화 (코사인 유사도 = 내적이 되도록) */
export function normalizeVector(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum) || 1;
  const result = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i += 1) result[i] = vector[i]! / norm;
  return result;
}

/** /v1/embeddings 응답 형식 */
interface EmbeddingResponse {
  data?: { index: number; embedding: number[] }[];
}

export class LlamaCppEmbeddingProvider implements EmbeddingProvider {
  /**
   * @param getBaseUrl 임베딩 서버 주소 (설정 변경 반영을 위해 함수로 받음)
   * @param getApiKey  임베딩 서버 API 키 (실행마다 바뀌므로 요청 시점에 읽는다. 외부 서버면 null)
   */
  constructor(
    private readonly getBaseUrl: () => string,
    private readonly getApiKey: ApiKeyGetter = () => null,
  ) {}

  async embed(texts: string[], signal: AbortSignal): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    let response: Response;
    try {
      response = await fetch(`${this.getBaseUrl()}/v1/embeddings`, {
        method: "POST",
        headers: llamaRequestHeaders(this.getApiKey),
        body: JSON.stringify({ input: texts, model: "local-embedding", encoding_format: "float" }),
        signal,
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new AppError("RUNTIME_UNAVAILABLE", `임베딩 서버에 연결할 수 없습니다(${this.getBaseUrl()}): ${errorMessage(error)}`);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new AppError("UPSTREAM_ERROR", `임베딩 서버 오류(HTTP ${response.status}): ${text.slice(0, 300)}`);
    }
    const payload = (await response.json()) as EmbeddingResponse;
    const items = [...(payload.data ?? [])].sort((a, b) => a.index - b.index);
    if (items.length !== texts.length) {
      throw new AppError("UPSTREAM_ERROR", `임베딩 결과 수(${items.length})가 입력 수(${texts.length})와 다릅니다.`);
    }
    return items.map((item) => normalizeVector(Float32Array.from(item.embedding)));
  }
}
