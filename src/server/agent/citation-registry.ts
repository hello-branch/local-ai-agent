/**
 * CitationRegistry – 실행 1건 안의 인용 번호 관리 (설계서 §7.3 인용 강제)
 * =============================================================================
 * search_documents를 여러 번 호출해도 같은 청크는 같은 번호, 새 청크는 다음 번호를 받는다.
 * → 최종 답변의 [n]이 어떤 문서·페이지인지 정확히 알 수 있고,
 *   검색 결과에 없던 번호(모델이 지어낸 인용)를 찾아낼 수 있다.
 */
import type { Citation } from "@/shared/types/agent-events";
import type { ChunkRecord } from "../repositories/document-repository";

export class CitationRegistry {
  private readonly byChunk = new Map<number, Citation>();
  private readonly byNumber = new Map<number, Citation>();

  /** 청크 등록 → 인용 번호 */
  register(chunk: ChunkRecord): Citation {
    const existing = this.byChunk.get(chunk.id);
    if (existing) return existing;
    const citation: Citation = {
      n: this.byNumber.size + 1,
      chunkId: chunk.id,
      documentId: chunk.documentId,
      documentName: chunk.documentName,
      collectionName: chunk.collectionName,
      pageFrom: chunk.pageFrom,
      pageTo: chunk.pageTo,
      preview: chunk.text.slice(0, 200),
      ocr: chunk.ocr,
      ocrConfidence: chunk.ocrConfidence,
    };
    this.byChunk.set(chunk.id, citation);
    this.byNumber.set(citation.n, citation);
    return citation;
  }

  get(n: number): Citation | undefined {
    return this.byNumber.get(n);
  }

  /** 등록된 인용 수 */
  get size(): number {
    return this.byNumber.size;
  }

  /**
   * 답변에서 [n] 표기를 찾아 검증한다.
   * @returns used: 답변에 쓰인 유효한 인용 / invalid: 검색 결과에 없던 번호
   */
  verify(answer: string): { used: Citation[]; invalid: number[] } {
    const numbers = new Set<number>();
    // [1], [1, 3], [1][2] 형식 모두 인식
    for (const match of answer.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)) {
      for (const n of match[1]!.split(",")) numbers.add(Number(n.trim()));
    }
    const used: Citation[] = [];
    const invalid: number[] = [];
    for (const n of [...numbers].sort((a, b) => a - b)) {
      const citation = this.byNumber.get(n);
      if (citation) used.push(citation);
      else invalid.push(n);
    }
    return { used, invalid };
  }
}
