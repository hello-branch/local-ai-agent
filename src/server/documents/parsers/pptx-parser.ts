/**
 * PPTX 파서 – [Phase 4 보강] (설계서 §7.1 "PPTX: 슬라이드 단위")
 * =============================================================================
 * Phase 2는 ppt/slides/slideN.xml의 글자만 파일 번호 순서로 모았다. Phase 4에서 보강한 점:
 *
 *   1) 실제 슬라이드 순서: presentation.xml의 <p:sldIdLst> 순서를 따른다.
 *      (슬라이드를 옮기거나 지우면 파일 번호와 보이는 순서가 달라진다. 관계 파일이 없으면 파일 번호 순서)
 *   2) 제목: 제목 자리표시자(type="title"/"ctrTitle")의 글자를 "# 슬라이드 N: 제목"으로 표시
 *   3) 표: <a:tbl>을 "| 셀 | 셀 |" 마크다운 표로 변환 (셀 글자가 한 줄씩 흩어지지 않게)
 *   4) 발표자 노트: 슬라이드 관계 파일(_rels)이 가리키는 notesSlide의 글자를 "## 발표자 노트"로 덧붙임
 *      (슬라이드 번호·날짜·바닥글 자리표시자는 제외)
 *   5) 숨김 슬라이드(show="0")는 제목 옆에 "(숨김)"으로 표시
 *
 * 슬라이드 1장 = 페이지 1개. 검색 결과의 "쪽"이 슬라이드 번호와 같다.
 * XML은 범용 파서 없이 정규식으로 필요한 부분만 읽는다(xml-text.ts와 같은 방식).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { extractParagraphs } from "./xml-text";
import type { ParsedDocument } from "./types";
import { DEFAULT_ZIP_LIMITS, readZipTextEntries, type ZipLimits } from "./zip-guard";

/** 관계 파일(.rels)의 Id → Target (Type으로 거를 수 있음) */
export function parseRelationships(xml: string, typeSuffix?: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const match of xml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const attrs = match[1] ?? "";
    const id = /\bId="([^"]+)"/.exec(attrs)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1];
    const type = /\bType="([^"]+)"/.exec(attrs)?.[1] ?? "";
    if (!id || !target) continue;
    if (typeSuffix && !type.endsWith(typeSuffix)) continue;
    result.set(id, target);
  }
  return result;
}

/** 관계 Target(상대 경로)을 ZIP 안의 경로로 (예: ppt/slides + ../notesSlides/notesSlide1.xml) */
function resolveTarget(baseDir: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  return path.posix.normalize(path.posix.join(baseDir, target));
}

/** presentation.xml 순서대로 슬라이드 경로 목록. 알 수 없으면 null */
export function orderedSlidePaths(presentationXml: string | undefined, presentationRels: string | undefined): string[] | null {
  if (!presentationXml || !presentationRels) return null;
  const rels = parseRelationships(presentationRels, "/slide");
  const ids = [...presentationXml.matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"/g)].map((m) => m[1]!);
  const paths = ids.map((id) => rels.get(id)).filter((t): t is string => Boolean(t)).map((t) => resolveTarget("ppt", t));
  return paths.length > 0 ? paths : null;
}

/** 도형(<p:sp>) 단위로 나누기 */
function shapes(xml: string): string[] {
  return [...xml.matchAll(/<p:sp\b[\s\S]*?<\/p:sp>/g)].map((m) => m[0]);
}

/** 도형의 자리표시자 종류 (없으면 null) */
function placeholderType(shapeXml: string): string | null {
  const ph = /<p:ph\b([^>]*)\/?>/.exec(shapeXml);
  if (!ph) return null;
  return /\btype="([^"]+)"/.exec(ph[1] ?? "")?.[1] ?? "body";
}

/** 표(<a:tbl>) → 마크다운 표 */
export function tableToMarkdown(tableXml: string): string {
  const rows = [...tableXml.matchAll(/<a:tr\b[\s\S]*?<\/a:tr>/g)].map((row) =>
    [...row[0].matchAll(/<a:tc\b[\s\S]*?<\/a:tc>/g)].map((cell) =>
      extractParagraphs(cell[0], "a:p", "a:t").join(" ").replace(/\|/g, "\\|"),
    ),
  );
  if (rows.length === 0) return "";
  const lines = rows.map((cells) => `| ${cells.join(" | ")} |`);
  // 첫 행을 머리글로 보고 구분선을 넣는다(마크다운 표 형식).
  const width = rows[0]?.length ?? 1;
  lines.splice(1, 0, `|${" --- |".repeat(width)}`);
  return lines.join("\n");
}

/** 슬라이드 XML → 제목·본문 */
export function extractSlide(slideXml: string): { title: string | null; body: string[]; hidden: boolean } {
  const hidden = /<p:sld\b[^>]*\bshow="0"/.test(slideXml);
  let title: string | null = null;
  const body: string[] = [];

  // 표는 먼저 꺼내 마크다운으로 바꾸고 본문에서 지운다(같은 글자가 두 번 나오지 않게).
  const tables: string[] = [];
  const withoutTables = slideXml.replace(/<a:tbl\b[\s\S]*?<\/a:tbl>/g, (table) => {
    tables.push(tableToMarkdown(table));
    return "";
  });

  for (const shape of shapes(withoutTables)) {
    const type = placeholderType(shape);
    // 슬라이드 번호·날짜·바닥글은 내용이 아니므로 제외
    if (type && ["sldNum", "dt", "ftr", "hdr"].includes(type)) continue;
    const paragraphs = extractParagraphs(shape, "a:p", "a:t");
    if (paragraphs.length === 0) continue;
    if (!title && (type === "title" || type === "ctrTitle")) {
      title = paragraphs.join(" ");
      continue;
    }
    body.push(...paragraphs);
  }
  // 그룹 도형 등 <p:sp> 밖의 글자(드물게 있음)도 놓치지 않도록, 도형이 하나도 없으면 전체에서 추출
  if (body.length === 0 && !title) body.push(...extractParagraphs(withoutTables, "a:p", "a:t"));
  body.push(...tables.filter(Boolean));
  return { title, body, hidden };
}

/** 발표자 노트 XML → 노트 문단 (슬라이드 이미지·번호 자리표시자 제외) */
export function extractNotes(notesXml: string): string[] {
  const result: string[] = [];
  for (const shape of shapes(notesXml)) {
    const type = placeholderType(shape);
    if (type && type !== "body") continue;
    result.push(...extractParagraphs(shape, "a:p", "a:t"));
  }
  return result;
}

export async function parsePptx(filePath: string, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<ParsedDocument> {
  const buffer = await fs.readFile(filePath);
  const wanted = (name: string) =>
    name === "ppt/presentation.xml" ||
    name === "ppt/_rels/presentation.xml.rels" ||
    /^ppt\/slides\/slide\d+\.xml$/.test(name) ||
    /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/.test(name) ||
    /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name);
  // 필요한 XML만 한도 안에서 푼다(슬라이드 이미지·동영상 등 미디어는 풀지 않음, 압축 폭탄 방어).
  const entries = readZipTextEntries(new Uint8Array(buffer), wanted, limits);

  const byNumber = (a: string, b: string) => Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0) - Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0);
  const fileOrder = [...entries.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(byNumber);
  const ordered = orderedSlidePaths(entries.get("ppt/presentation.xml"), entries.get("ppt/_rels/presentation.xml.rels"));
  const slidePaths = (ordered ?? fileOrder).filter((p) => entries.has(p));

  const pages = slidePaths.map((slidePath, index) => {
    const slideNo = index + 1;
    const { title, body, hidden } = extractSlide(entries.get(slidePath)!);

    // 슬라이드 관계 파일에서 노트 찾기
    const relsPath = slidePath.replace(/^ppt\/slides\//, "ppt/slides/_rels/") + ".rels";
    const notesTarget = [...parseRelationships(entries.get(relsPath) ?? "", "/notesSlide").values()][0];
    const notes = notesTarget ? extractNotes(entries.get(resolveTarget("ppt/slides", notesTarget)) ?? "") : [];

    const heading = `# 슬라이드 ${slideNo}${title ? `: ${title}` : ""}${hidden ? " (숨김)" : ""}`;
    const lines = [heading, ...body];
    if (notes.length > 0) lines.push("", "## 발표자 노트", ...notes);
    return { pageNo: slideNo, text: lines.join("\n"), ocrSource: null };
  });
  return { pages };
}
