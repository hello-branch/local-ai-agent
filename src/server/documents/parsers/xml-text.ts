/**
 * XML/HTML 텍스트 추출 도우미 (PPTX, HWPX, DOCX 공용)
 * =============================================================================
 * 오피스 문서(OOXML, OWPML)는 ZIP 안의 XML이다. 본문 텍스트는 정해진 태그 안에만 있으므로
 * 범용 XML 파서 없이 정규식으로 필요한 태그만 뽑는다. (의존성 최소화, 대용량에서도 빠름)
 */

/** XML 엔티티(&lt; &amp; &#44032; 등)를 실제 문자로 변환 */
export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

/**
 * 문단 태그 안의 텍스트 태그를 모아 문단 목록으로 만든다.
 * @param xml        XML 원문
 * @param paragraph  문단 태그 이름 (예: "a:p", "hp:p")
 * @param textTag    텍스트 태그 이름 (예: "a:t", "hp:t")
 */
export function extractParagraphs(xml: string, paragraph: string, textTag: string): string[] {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const paragraphPattern = new RegExp(`<${escape(paragraph)}[\\s>][\\s\\S]*?</${escape(paragraph)}>`, "g");
  const textPattern = new RegExp(`<${escape(textTag)}(?:\\s[^>]*)?>([\\s\\S]*?)</${escape(textTag)}>`, "g");

  const paragraphs: string[] = [];
  for (const match of xml.matchAll(paragraphPattern)) {
    // 안쪽 태그를 먼저 지운 뒤 엔티티를 푼다. 순서가 반대면 본문의 "&lt;개정 2021.3.2&gt;"가
    // "<개정 2021.3.2>"로 풀린 다음 태그로 오인되어 통째로 지워진다(규정 문서의 <개정>·<별표 1> 등).
    const parts = [...match[0].matchAll(textPattern)].map((m) => decodeXmlEntities((m[1] ?? "").replace(/<[^>]+>/g, "")));
    const text = parts.join("").trim();
    if (text) paragraphs.push(text);
  }
  return paragraphs;
}

/**
 * 간단한 HTML → 텍스트 변환 (mammoth가 만든 DOCX HTML 전용)
 * 제목은 "#" 접두어, 목록은 "- ", 표 행은 "| a | b |" 형식으로 남겨 청킹·검색에 활용한다.
 */
export function htmlToStructuredText(html: string): string {
  return decodeXmlEntities(
    html
      .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, inner: string) => `\n\n${"#".repeat(Number(level))} ${inner}\n\n`)
      .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, "\n- $1")
      .replace(/<\/t[dh]>\s*<t[dh][^>]*>/gi, " | ")
      .replace(/<tr[^>]*>/gi, "\n| ")
      .replace(/<\/tr>/gi, " |")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
