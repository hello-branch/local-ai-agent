/**
 * 문서 → 문단 목록 추출 (doc-compare 전용)
 * =============================================================================
 * 지원 형식
 *   - 텍스트 : .txt .md .csv .tsv .json .xml .html .log, 소스 코드 등 (UTF-8 / EUC-KR 자동 판별)
 *   - Office : .docx (Word), .pptx (PowerPoint, 슬라이드 순서대로)
 *   - 한글   : .hwpx (한컴오피스 2014 이상 기본 형식). 구형 .hwp(바이너리)는 지원하지 않는다.
 *   - PDF    : .pdf (앱에 포함된 pdfjs-dist 사용, 스캔 PDF는 글자가 없어 비교 불가)
 *
 * docx·pptx·hwpx는 ZIP 안의 XML이므로, 외부 라이브러리 없이 Node 내장 zlib로 직접 읽는다.
 * (플러그인은 앱 번들 밖에서 실행되므로 의존성을 최소화한다)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { decodeBytes, loadAppModule, PluginError } from "./plugin-io.mjs";

/** ZIP 항목 하나의 압축 해제 크기 상한 (압축 폭탄 방지) */
const MAX_ENTRY_BYTES = 100 * 1024 * 1024;

// -----------------------------------------------------------------------------
// ZIP 읽기 (중앙 디렉터리 기준)
// -----------------------------------------------------------------------------

/** ZIP 파일 → Map<항목 이름, () => Buffer> */
export function readZip(buffer) {
  // 1) End of Central Directory(EOCD) 찾기: 끝에서부터 서명 0x06054b50 검색 (주석 최대 64KB)
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65_535); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new PluginError("ZIP 형식이 아닙니다(손상되었거나 암호가 걸린 문서일 수 있습니다).");
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);

  const entries = new Map();
  for (let n = 0; n < count; n += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new PluginError("ZIP 중앙 디렉터리가 손상되었습니다.");
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;

    entries.set(name, () => {
      if (flags & 0x1) throw new PluginError("암호가 걸린 문서는 비교할 수 없습니다.");
      if (size > MAX_ENTRY_BYTES) throw new PluginError("문서 내부 항목이 너무 큽니다.");
      // 로컬 헤더의 이름·추가 필드 길이는 중앙 디렉터리와 다를 수 있어 다시 읽는다.
      const localNameLength = buffer.readUInt16LE(localOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      const data = buffer.subarray(start, start + compressedSize);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
      throw new PluginError(`지원하지 않는 ZIP 압축 방식입니다(${method}).`);
    });
  }
  return entries;
}

// -----------------------------------------------------------------------------
// XML 문단 추출
// -----------------------------------------------------------------------------

/** XML 문자 참조 해석 */
function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * XML에서 문단 텍스트 목록을 뽑는다.
 * @param xml       XML 문자열
 * @param paragraph 문단 태그 (예: "w:p", "hp:p", "a:p")
 * @param text      글자 태그 (예: "w:t", "hp:t", "a:t")
 * @param tabTag    탭 태그 (있으면 공백 하나로)
 */
function xmlParagraphs(xml, paragraph, text, tabTag) {
  const result = [];
  const paraPattern = new RegExp(`<${paragraph}[\\s>][\\s\\S]*?</${paragraph}>|<${paragraph}/>`, "g");
  const textPattern = new RegExp(`<${text}(?:\\s[^>]*)?>([\\s\\S]*?)</${text}>|<${tabTag}\\b[^>]*/>`, "g");
  for (const match of xml.matchAll(paraPattern)) {
    let line = "";
    for (const part of match[0].matchAll(textPattern)) {
      // hwpx의 hp:t 안에는 <hp:tab/> 같은 하위 태그가 섞일 수 있어 태그를 지운다.
      line += part[1] === undefined ? " " : decodeEntities(part[1].replace(/<[^>]+>/g, " "));
    }
    result.push(line.replace(/\s+/g, " ").trim());
  }
  return result;
}

/** 파일 이름 안의 숫자 순서로 정렬 (slide2 < slide10, section0 < section1) */
function byNumber(a, b) {
  const na = Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0);
  const nb = Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0);
  return na - nb;
}

function extractDocx(buffer) {
  const zip = readZip(buffer);
  const doc = zip.get("word/document.xml");
  if (!doc) throw new PluginError("Word 문서 본문(word/document.xml)을 찾을 수 없습니다.");
  return xmlParagraphs(doc().toString("utf8"), "w:p", "w:t", "w:tab");
}

function extractPptx(buffer) {
  const zip = readZip(buffer);
  const slides = [...zip.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(byNumber);
  if (slides.length === 0) throw new PluginError("슬라이드를 찾을 수 없습니다.");
  return slides.flatMap((name, index) => [`[슬라이드 ${index + 1}]`, ...xmlParagraphs(zip.get(name)().toString("utf8"), "a:p", "a:t", "a:tab")]);
}

function extractHwpx(buffer) {
  const zip = readZip(buffer);
  const sections = [...zip.keys()].filter((n) => /^Contents\/section\d+\.xml$/i.test(n)).sort(byNumber);
  if (sections.length === 0) throw new PluginError("한글(hwpx) 본문(Contents/section*.xml)을 찾을 수 없습니다.");
  return sections.flatMap((name) => xmlParagraphs(zip.get(name)().toString("utf8"), "hp:p", "hp:t", "hp:tab"));
}

async function extractPdf(buffer) {
  const pdfjs = await loadAppModule("pdfjs-dist", "pdfjs-dist/legacy/build/pdf.mjs");
  // 한글 PDF는 CMap이 있어야 글자가 제대로 나온다 → 패키지 폴더 위치를 계산
  const baseDir = pdfjsPackageDir();
  const task = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    ...(baseDir
      ? {
          cMapUrl: `${pathToFileURL(path.join(baseDir, "cmaps")).href}/`,
          cMapPacked: true,
          standardFontDataUrl: `${pathToFileURL(path.join(baseDir, "standard_fonts")).href}/`,
        }
      : {}),
    enableXfa: false,
    verbosity: 0,
  });
  try {
    const pdf = await task.promise;
    const lines = [];
    for (let pageNo = 1; pageNo <= pdf.numPages; pageNo += 1) {
      const page = await pdf.getPage(pageNo);
      const content = await page.getTextContent();
      const text = content.items.map((item) => (item.str ?? "") + (item.hasEOL ? "\n" : "")).join("");
      lines.push(`[${pageNo}쪽]`, ...text.split(/\r?\n/));
      page.cleanup();
    }
    if (lines.every((l) => !l.trim() || /^\[\d+쪽\]$/.test(l))) {
      throw new PluginError("PDF에서 글자를 찾을 수 없습니다(스캔 이미지 PDF는 비교할 수 없습니다).");
    }
    return lines;
  } finally {
    await task.destroy();
  }
}

/** pdfjs-dist 패키지 폴더 (cmaps 위치) */
function pdfjsPackageDir() {
  const candidates = [
    process.env.LAA_NODE_MODULES && path.join(process.env.LAA_NODE_MODULES, "pdfjs-dist"),
    // 개발 환경: <프로젝트>/plugins/doc-compare/lib → <프로젝트>/node_modules
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../node_modules/pdfjs-dist"),
  ].filter(Boolean);
  return candidates.find((dir) => fs.existsSync(path.join(dir, "cmaps"))) ?? null;
}

// -----------------------------------------------------------------------------
// 진입점
// -----------------------------------------------------------------------------

/** 텍스트로 비교할 수 없는 형식 */
const BINARY_EXTENSIONS = new Set([".hwp", ".doc", ".ppt", ".xls", ".xlsx", ".zip", ".png", ".jpg", ".jpeg", ".gif", ".exe", ".dll"]);

/**
 * 파일 → 문단(줄) 목록
 * @returns {Promise<{ kind: string, lines: string[] }>}
 */
export async function extractParagraphs(absolutePath) {
  const ext = path.extname(absolutePath).toLowerCase();
  const buffer = fs.readFileSync(absolutePath);
  switch (ext) {
    case ".docx":
      return { kind: "Word 문서", lines: extractDocx(buffer) };
    case ".pptx":
      return { kind: "PowerPoint", lines: extractPptx(buffer) };
    case ".hwpx":
      return { kind: "한글 문서", lines: extractHwpx(buffer) };
    case ".pdf":
      return { kind: "PDF", lines: await extractPdf(buffer) };
    case ".hwp":
      throw new PluginError("구형 한글(.hwp) 파일은 직접 비교할 수 없습니다. 한글에서 [다른 이름으로 저장 → HWPX]로 저장한 뒤 비교하세요.");
    case ".doc":
    case ".ppt":
      throw new PluginError(`구형 Office 형식(${ext})은 지원하지 않습니다. ${ext}x 형식으로 저장한 뒤 비교하세요.`);
    default:
      if (BINARY_EXTENSIONS.has(ext) || buffer.subarray(0, 8000).includes(0)) {
        throw new PluginError(`텍스트로 비교할 수 없는 형식입니다(${ext || "확장자 없음"}).`);
      }
      return { kind: "텍스트", lines: decodeBytes(buffer).split(/\r\n|\r|\n/) };
  }
}
