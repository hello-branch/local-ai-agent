/**
 * SearchService – 하이브리드 문서 검색 (설계서 §7.3)
 * =============================================================================
 * 세 가지 방식으로 후보를 찾고 RRF(Reciprocal Rank Fusion)로 합친다.
 *
 *   1) 단어 검색 (FTS5 unicode61 + 접두어)
 *      "연차" → "연차"* 로 검색해 "연차는", "연차를"처럼 조사가 붙은 어절도 찾는다.
 *   2) 3글자 검색 (FTS5 trigram)
 *      띄어쓰기 없는 복합어 중간 일치를 보완한다. 3글자 이상 검색어만 사용.
 *   3) 의미 검색 (임베딩 코사인 유사도)
 *      표현이 달라도 뜻이 비슷한 문장을 찾는다. 임베딩이 꺼져 있거나 실패하면 생략.
 *
 *   RRF 점수 = Σ 1 / (k + 순위)   (k = rag.rrfK, 기본 60)
 *   → 여러 방식에서 모두 상위에 오른 청크가 최종 상위가 된다. 점수 척도가 다른 방식을 공정하게 합칠 수 있다.
 *
 * 벡터 검색은 컬렉션별 임베딩을 메모리에 캐시하고, 문서가 바뀌면 invalidate()로 비운다.
 */
import type { AuthUser } from "@/shared/schemas/auth";
import { canReadCollection } from "../documents/collection-access";
import { errorMessage } from "../errors";
import type { ChunkRecord, DocumentRepository, EmbeddingMatrix } from "../repositories/document-repository";
import type { ConfigService } from "./config-service";
import type { EmbeddingService } from "./embedding-service";

export interface SearchHit {
  chunk: ChunkRecord;
  /** RRF 점수 */
  score: number;
  /** 어떤 방식에서 찾았는지 */
  matchedBy: ("word" | "trigram" | "vector")[];
}

export interface SearchResult {
  hits: SearchHit[];
  /** 의미 검색을 못 했을 때 등 안내 */
  warnings: string[];
}

/**
 * 검색어를 단어로 나눈다. (문장부호 제거, 1글자 제외, 중복 제거, 최대 12개)
 * 1글자 단어는 보통 조사·잡음이라 빼지만, 남는 단어가 하나도 없으면(예: "법", "세 금") 1글자 단어도 쓴다.
 * 한국어는 한 음절 핵심어("법", "세")가 있어 질의가 통째로 비면 키워드 검색이 아예 안 되기 때문이다.
 * (단어 검색은 접두어 검색이라 "법"* → "법은", "법률"도 찾는다. 3글자 검색에는 쓰이지 않는다.)
 */
export function extractTerms(query: string): string[] {
  const all = query
    .toLowerCase()
    .split(/[\s,.;:!?()[\]{}"'`~@#$%^&*+=|\\/<>·…「」『』“”‘’-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const terms = all.filter((t) => t.length >= 2);
  return [...new Set(terms.length > 0 ? terms : all)].slice(0, 12);
}

/** FTS5 질의 문자열 안전하게 만들기 (각 단어를 큰따옴표로 감싸 연산자로 해석되지 않게) */
const quote = (term: string) => `"${term.replace(/"/g, '""')}"`;

export function buildWordQuery(terms: string[]): string {
  return terms.map((t) => `${quote(t)}*`).join(" OR ");
}

export function buildTrigramQuery(terms: string[]): string {
  return terms
    .filter((t) => [...t].length >= 3)
    .map(quote)
    .join(" OR ");
}

/** 캐시된 컬렉션 임베딩 (n × dim 연속 행렬) */
interface VectorCacheEntry extends EmbeddingMatrix {
  /** 이 캐시를 만든 임베딩 모델 (설정에서 모델이 바뀌면 다시 읽는다) */
  modelId: string;
}

/**
 * 여러 행렬에서 질의 벡터와의 내적 상위 k개 청크 ID를 점수 내림차순으로 고른다.
 * =============================================================================
 * 전체 점수를 배열로 만들어 정렬하면 O(n log n) 시간과 n개 객체 할당이 생긴다.
 * 크기 k의 최소 힙(가장 낮은 점수가 루트)만 유지하면 O(n log k)이고 추가 할당은 k개뿐이다.
 * 같은 점수는 먼저 나온 행이 앞선다(정렬 기반 구현과 같은 순서 – 결과가 실행마다 흔들리지 않게).
 * 질의와 차원이 다른 행렬은 건너뛴다(모델로 거른 뒤라 정상이면 없음 – 손상 데이터 안전장치).
 */
export function topKByDot(matrices: readonly Pick<EmbeddingMatrix, "dim" | "ids" | "data">[], query: Float32Array, k: number): number[] {
  if (k <= 0) return [];
  const dim = query.length;
  const heapScore = new Float64Array(k);
  /** 행의 전역 순번 (동점 처리용) */
  const heapOrder = new Float64Array(k);
  const heapId = new Float64Array(k);
  let size = 0;
  let order = 0;

  /** a가 b보다 "나쁜가" (점수가 낮거나, 같으면 나중에 나옴) – 힙 루트에는 가장 나쁜 원소 */
  const worse = (sa: number, oa: number, sb: number, ob: number) => sa < sb || (sa === sb && oa > ob);
  const swap = (i: number, j: number) => {
    const s = heapScore[i]!;
    heapScore[i] = heapScore[j]!;
    heapScore[j] = s;
    const o = heapOrder[i]!;
    heapOrder[i] = heapOrder[j]!;
    heapOrder[j] = o;
    const d = heapId[i]!;
    heapId[i] = heapId[j]!;
    heapId[j] = d;
  };
  const siftDown = (start: number) => {
    let i = start;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let smallest = i;
      if (left < size && worse(heapScore[left]!, heapOrder[left]!, heapScore[smallest]!, heapOrder[smallest]!)) smallest = left;
      if (right < size && worse(heapScore[right]!, heapOrder[right]!, heapScore[smallest]!, heapOrder[smallest]!)) smallest = right;
      if (smallest === i) return;
      swap(i, smallest);
      i = smallest;
    }
  };
  const siftUp = (start: number) => {
    let i = start;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!worse(heapScore[i]!, heapOrder[i]!, heapScore[parent]!, heapOrder[parent]!)) return;
      swap(i, parent);
      i = parent;
    }
  };

  for (const matrix of matrices) {
    if (matrix.dim !== dim || matrix.ids.length === 0) {
      order += matrix.ids.length;
      continue;
    }
    const { data, ids } = matrix;
    const rows = ids.length;
    for (let r = 0, base = 0; r < rows; r += 1, base += dim, order += 1) {
      // 핫 루프: 행 우선 연속 배열을 순서대로 읽어 캐시 적중률을 높인다.
      let dot = 0;
      for (let i = 0; i < dim; i += 1) dot += data[base + i]! * query[i]!;
      if (size < k) {
        heapScore[size] = dot;
        heapOrder[size] = order;
        heapId[size] = ids[r]!;
        size += 1;
        siftUp(size - 1);
      } else if (worse(heapScore[0]!, heapOrder[0]!, dot, order)) {
        heapScore[0] = dot;
        heapOrder[0] = order;
        heapId[0] = ids[r]!;
        siftDown(0);
      }
    }
  }

  // 힙에서 꺼내 점수 내림차순으로 정리 (k개뿐이라 정렬 비용은 무시할 만함)
  const picked = Array.from({ length: size }, (_, i) => i).sort((a, b) =>
    worse(heapScore[a]!, heapOrder[a]!, heapScore[b]!, heapOrder[b]!) ? 1 : -1,
  );
  return picked.map((i) => heapId[i]!);
}

export class SearchService {
  private readonly vectorCache = new Map<string, VectorCacheEntry>();

  constructor(
    private readonly configService: ConfigService,
    private readonly repository: DocumentRepository,
    private readonly embeddingService: EmbeddingService,
  ) {}

  /** 컬렉션 문서가 바뀌면 호출 (벡터 캐시 무효화) */
  invalidate(collectionId?: string): void {
    if (collectionId) this.vectorCache.delete(collectionId);
    else this.vectorCache.clear();
  }

  /**
   * 검색 대상 컬렉션 ID (지정이 없으면 사용자가 읽을 수 있는 전체)
   * [Phase 3] user를 주면 접근 권한이 있는 컬렉션만 남긴다. (없으면 내부 호출로 보고 전체)
   */
  resolveCollections(collectionIds?: string[] | null, user?: AuthUser): string[] {
    const all = this.repository
      .listCollections()
      .filter((c) => !user || canReadCollection(user, c))
      .map((c) => c.id);
    if (!collectionIds || collectionIds.length === 0) return all;
    return collectionIds.filter((id) => all.includes(id));
  }

  async search(
    query: string,
    options: { collectionIds?: string[] | null; topK?: number; signal: AbortSignal; user?: AuthUser },
  ): Promise<SearchResult> {
    const { rag } = this.configService.get();
    const topK = options.topK ?? rag.topK;
    const pool = rag.candidatePoolSize;
    const collections = this.resolveCollections(options.collectionIds, options.user);
    const warnings: string[] = [];
    if (collections.length === 0) return { hits: [], warnings: ["검색할 문서 컬렉션이 없습니다."] };

    const terms = extractTerms(query);
    const rankings: { method: SearchHit["matchedBy"][number]; ids: number[] }[] = [];

    // 1), 2) 키워드 검색
    if (terms.length > 0) {
      rankings.push({
        method: "word",
        ids: this.repository.fullTextSearch("chunks_fts_word", buildWordQuery(terms), collections, pool).map((r) => r.id),
      });
      const trigram = buildTrigramQuery(terms);
      if (trigram) {
        rankings.push({
          method: "trigram",
          ids: this.repository.fullTextSearch("chunks_fts_tri", trigram, collections, pool).map((r) => r.id),
        });
      }
    }

    // 3) 의미 검색
    if (this.embeddingService.isEnabled()) {
      try {
        rankings.push({ method: "vector", ids: await this.vectorSearch(query, collections, pool, options.signal) });
      } catch (error) {
        if (options.signal.aborted) throw error;
        warnings.push(`의미 검색을 하지 못해 키워드 검색만 사용했습니다: ${errorMessage(error)}`);
      }
    }

    // RRF 병합
    const scores = new Map<number, { score: number; matchedBy: Set<SearchHit["matchedBy"][number]> }>();
    for (const { method, ids } of rankings) {
      ids.forEach((id, rank) => {
        const entry = scores.get(id) ?? { score: 0, matchedBy: new Set() };
        entry.score += 1 / (rag.rrfK + rank + 1);
        entry.matchedBy.add(method);
        scores.set(id, entry);
      });
    }
    const top = [...scores.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, topK);
    const chunks = new Map(this.repository.getChunks(top.map(([id]) => id)).map((c) => [c.id, c]));

    return {
      hits: top
        .map(([id, entry]) => {
          const chunk = chunks.get(id);
          return chunk ? { chunk, score: entry.score, matchedBy: [...entry.matchedBy] } : null;
        })
        .filter((hit): hit is SearchHit => hit !== null),
      warnings,
    };
  }

  /** 의미 검색: 검색어 임베딩과 청크 임베딩의 내적(정규화 벡터이므로 코사인 유사도) 상위 n개 */
  private async vectorSearch(query: string, collections: string[], limit: number, signal: AbortSignal): Promise<number[]> {
    const entries = collections.map((id) => this.loadVectors(id));
    if (entries.every((e) => e.ids.length === 0)) return [];

    const [queryVector] = await this.embeddingService.embed([query], "query", signal);
    if (!queryVector) return [];

    // 다른 모델의 벡터는 loadEmbeddingMatrix에서 이미 걸렀다. 차원이 다른 행렬은 topKByDot이 건너뛴다.
    return topKByDot(entries, queryVector, limit);
  }

  /** 컬렉션 벡터 로드 (현재 임베딩 모델로 만든 청크만, 연속 행렬로) */
  private loadVectors(collectionId: string): VectorCacheEntry {
    const modelId = this.embeddingService.modelId;
    const cached = this.vectorCache.get(collectionId);
    if (cached && cached.modelId === modelId) return cached;
    const entry: VectorCacheEntry = { modelId, ...this.repository.loadEmbeddingMatrix(collectionId, modelId) };
    this.vectorCache.set(collectionId, entry);
    return entry;
  }
}
