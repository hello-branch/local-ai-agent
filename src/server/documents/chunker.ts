/**
 * 청커 – 페이지 텍스트를 검색 단위(청크)로 나누기 (설계서 §7.3)
 * =============================================================================
 * 규칙
 *   1) 문단(빈 줄) 경계에서 자르는 것을 우선한다. 한 문단이 너무 길면 문장 → 글자 단위로 자른다.
 *   2) 청크 크기는 목표 토큰(rag.chunkTokens, 기본 500)에 맞춘다. (토큰 수는 추정치)
 *   3) 앞 청크의 끝부분(rag.chunkOverlapRatio, 기본 15%)을 다음 청크 앞에 겹쳐 넣어
 *      문장이 청크 경계에서 끊겨도 검색에서 놓치지 않게 한다.
 *   4) "# 제목" 줄을 만나면 현재 제목 경로를 갱신해 청크마다 heading으로 저장한다.
 *      (임베딩·화면 표시에서 "문서명 > 제목"으로 맥락을 보존)
 *   5) 청크가 걸친 페이지 범위(pageFrom~pageTo)와 OCR 여부·최저 신뢰도를 함께 기록한다.
 */
import { estimateTextTokens } from "../llm/token-estimate";

export interface ChunkerPage {
  pageNo: number;
  text: string;
  ocr: boolean;
  ocrConfidence: number | null;
}

export interface ChunkDraft {
  chunkIndex: number;
  pageFrom: number;
  pageTo: number;
  heading: string;
  text: string;
  ocr: boolean;
  ocrConfidence: number | null;
}

/** 문단 1개 (어느 페이지에서 왔는지 함께 보관) */
interface Piece {
  text: string;
  page: ChunkerPage;
  heading: string;
}

/** 긴 문단을 목표 크기 이하로 자른다. (문장 끝 → 글자 수 순서) */
function splitLong(text: string, targetTokens: number): string[] {
  if (estimateTextTokens(text) <= targetTokens) return [text];
  // 문장 단위 분리: 마침표·물음표·느낌표·한국어 종결 "다." 뒤 공백
  const sentences = text.split(/(?<=[.!?。]|다\.)\s+/);
  const parts: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    const candidate = current ? `${current} ${sentence}` : sentence;
    if (estimateTextTokens(candidate) > targetTokens && current) {
      parts.push(current);
      current = sentence;
    } else {
      current = candidate;
    }
  }
  if (current) parts.push(current);

  // 문장 하나가 여전히 너무 길면 글자 수로 자른다. (한글 기준 대략 토큰 ≈ 글자)
  return parts.flatMap((part) => {
    if (estimateTextTokens(part) <= targetTokens) return [part];
    const size = Math.max(50, Math.floor(targetTokens * 0.9));
    const pieces: string[] = [];
    for (let i = 0; i < part.length; i += size) pieces.push(part.slice(i, i + size));
    return pieces;
  });
}

/** 텍스트 끝부분에서 대략 n토큰만큼 (겹침용) */
function tailByTokens(text: string, tokens: number): string {
  if (tokens <= 0) return "";
  let start = text.length;
  while (start > 0 && estimateTextTokens(text.slice(start)) < tokens) start -= 20;
  // 단어 중간에서 시작하지 않도록 다음 공백부터
  const slice = text.slice(Math.max(0, start));
  const firstSpace = slice.indexOf(" ");
  return firstSpace > 0 && firstSpace < 30 ? slice.slice(firstSpace + 1) : slice;
}

export function chunkPages(
  pages: ChunkerPage[],
  options: { chunkTokens: number; overlapRatio: number },
): ChunkDraft[] {
  // 1) 페이지 → 문단 조각 (제목 경로 추적)
  const pieces: Piece[] = [];
  const headingStack: string[] = [];
  for (const page of pages) {
    const paragraphs = page.text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    for (const paragraph of paragraphs) {
      const headingMatch = /^(#{1,6})\s+(.+)$/.exec(paragraph.split("\n")[0]!);
      if (headingMatch) {
        const level = headingMatch[1]!.length;
        headingStack.length = level - 1;
        headingStack[level - 1] = headingMatch[2]!.trim().slice(0, 80);
      }
      for (const part of splitLong(paragraph, options.chunkTokens)) {
        pieces.push({ text: part, page, heading: headingStack.filter(Boolean).join(" > ") });
      }
    }
  }

  // 2) 문단 조각을 목표 크기까지 모아 청크로
  const chunks: ChunkDraft[] = [];
  const overlapTokens = Math.floor(options.chunkTokens * options.overlapRatio);
  let buffer: Piece[] = [];
  let carry = "";

  const flush = () => {
    if (buffer.length === 0) return;
    const body = buffer.map((p) => p.text).join("\n\n");
    const ocrPages = buffer.filter((p) => p.page.ocr);
    const confidences = ocrPages.map((p) => p.page.ocrConfidence).filter((c): c is number => c !== null);
    chunks.push({
      chunkIndex: chunks.length,
      pageFrom: Math.min(...buffer.map((p) => p.page.pageNo)),
      pageTo: Math.max(...buffer.map((p) => p.page.pageNo)),
      heading: buffer[0]!.heading,
      text: carry ? `${carry}\n\n${body}` : body,
      ocr: ocrPages.length > 0,
      ocrConfidence: confidences.length > 0 ? Math.min(...confidences) : null,
    });
    carry = tailByTokens(body, overlapTokens);
    buffer = [];
  };

  for (const piece of pieces) {
    const current = buffer.map((p) => p.text).join("\n\n");
    if (buffer.length > 0 && estimateTextTokens(`${current}\n\n${piece.text}`) > options.chunkTokens) flush();
    buffer.push(piece);
  }
  flush();
  return chunks;
}

/** 임베딩 입력 텍스트: "문서명 > 제목" 맥락 + 본문 */
export function embeddingInput(documentName: string, chunk: Pick<ChunkDraft, "heading" | "text">): string {
  const context = chunk.heading ? `${documentName} > ${chunk.heading}` : documentName;
  return `${context}\n${chunk.text}`;
}
