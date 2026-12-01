/**
 * 문서 비교 플러그인 (compare_documents)
 * =============================================================================
 * 작업 폴더 안의 두 문서(원본·수정본)를 문단 단위로 비교해 바뀐 곳을 정리한다.
 *   - 문단 수정: 단어 단위로 [-삭제-]{+추가+} 표시
 *   - 문단 추가·삭제: 위치(문단 번호, PDF 쪽·슬라이드 번호)와 함께 표시
 *   - 전체 유사도와 변경 건수 요약
 * 읽기 전용(safe)이며 파일을 만들거나 고치지 않는다.
 *
 * 입력(JSON): { original, revised, contextLines?, maxChanges?, ignoreWhitespace? }
 */
import path from "node:path";
import { diffSequences, inlineWordDiff, similarity } from "./lib/diff.mjs";
import { extractParagraphs } from "./lib/extract.mjs";
import { clip, displayPath, PluginError, resolveInputFile, runPlugin } from "./lib/plugin-io.mjs";

/** 비교할 파일 크기 상한 */
const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** 문단 수 상한 (이보다 많으면 비교 시간이 길어짐) */
const MAX_LINES = 50_000;
/** 한 문단 표시 길이 */
const MAX_SHOW = 400;
/** 쪽·슬라이드 구분 표시 (비교 대상이 아니라 위치 안내용) */
const MARKER = /^\[(\d+쪽|슬라이드 \d+)\]$/;

/**
 * 추출한 줄 → 비교용 문단 목록
 * 빈 줄은 빼고, 각 문단의 위치(문단 번호, 쪽·슬라이드)를 기억한다.
 */
function toParagraphs(lines, ignoreWhitespace) {
  const items = [];
  let section = null;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (MARKER.test(trimmed)) {
      section = trimmed.slice(1, -1);
      continue;
    }
    if (!trimmed) continue;
    items.push({
      key: ignoreWhitespace ? trimmed.replace(/\s+/g, " ") : raw.replace(/\s+$/, ""),
      text: trimmed,
      no: items.length + 1,
      section,
    });
  }
  return items;
}

/** 위치 표시: "12번째 문단(3쪽)" */
function where(item) {
  if (!item) return "끝";
  return item.section ? `${item.no}번째 문단(${item.section})` : `${item.no}번째 문단`;
}

/**
 * 변경 덩어리(연속된 삭제·추가) → 변경 항목 목록
 * 삭제 문단과 추가 문단을 순서대로 짝지어, 비슷하면(유사도 0.5 이상) "수정"으로 본다.
 */
function classifyHunk(deleted, inserted) {
  const changes = [];
  let j = 0;
  for (const del of deleted) {
    // 아직 짝이 없는 추가 문단 중 앞쪽 몇 개에서 가장 비슷한 것을 찾는다.
    let best = -1;
    let bestScore = 0.5;
    for (let k = j; k < Math.min(inserted.length, j + 5); k += 1) {
      const score = similarity(del.key, inserted[k].key);
      if (score >= bestScore) {
        best = k;
        bestScore = score;
      }
    }
    if (best < 0) {
      changes.push({ type: "삭제", before: del });
      continue;
    }
    for (; j < best; j += 1) changes.push({ type: "추가", after: inserted[j] });
    changes.push({ type: "수정", before: del, after: inserted[best], score: bestScore });
    j = best + 1;
  }
  for (; j < inserted.length; j += 1) changes.push({ type: "추가", after: inserted[j] });
  return changes;
}

async function main(input) {
  const contextLines = Number.isInteger(input.contextLines) ? Math.min(Math.max(input.contextLines, 0), 3) : 1;
  const maxChanges = Number.isInteger(input.maxChanges) ? Math.min(Math.max(input.maxChanges, 1), 200) : 30;
  const ignoreWhitespace = input.ignoreWhitespace !== false;

  const originalPath = resolveInputFile(input.original, "원본", MAX_FILE_BYTES);
  const revisedPath = resolveInputFile(input.revised, "수정본", MAX_FILE_BYTES);
  if (path.resolve(originalPath) === path.resolve(revisedPath)) throw new PluginError("원본과 수정본이 같은 파일입니다.");

  const [original, revised] = await Promise.all([extractParagraphs(originalPath), extractParagraphs(revisedPath)]);
  const a = toParagraphs(original.lines, ignoreWhitespace);
  const b = toParagraphs(revised.lines, ignoreWhitespace);
  if (a.length > MAX_LINES || b.length > MAX_LINES) {
    throw new PluginError(`문단이 너무 많습니다(최대 ${MAX_LINES.toLocaleString("ko-KR")}개). 문서를 나눠서 비교하세요.`);
  }

  const ops = diffSequences(
    a.map((p) => p.key),
    b.map((p) => p.key),
    20_000,
  );
  const header = [
    "문서 비교 결과",
    `- 원본: ${displayPath(originalPath)} (${original.kind}, 문단 ${a.length.toLocaleString("ko-KR")}개)`,
    `- 수정본: ${displayPath(revisedPath)} (${revised.kind}, 문단 ${b.length.toLocaleString("ko-KR")}개)`,
  ];
  if (!ops) {
    return [...header, "- 결과: 두 문서가 너무 많이 달라 문단 단위 비교를 할 수 없습니다(사실상 다른 문서)."].join("\n");
  }

  // 1) 연속된 삭제·추가를 덩어리로 묶어 변경 항목으로
  const changes = [];
  let deleted = [];
  let inserted = [];
  let lastEqual = null; // 덩어리 직전의 같은 문단 (원본 기준 위치 안내용)
  const flush = () => {
    if (deleted.length === 0 && inserted.length === 0) return;
    for (const change of classifyHunk(deleted, inserted)) changes.push({ ...change, anchor: lastEqual });
    deleted = [];
    inserted = [];
  };
  let equalCount = 0;
  for (const op of ops) {
    if (op.type === "equal") {
      flush();
      equalCount += 1;
      lastEqual = { a: op.aIndex, b: op.bIndex };
    } else if (op.type === "delete") deleted.push(a[op.aIndex]);
    else inserted.push(b[op.bIndex]);
  }
  flush();

  const count = (type) => changes.filter((c) => c.type === type).length;
  const ratio = a.length + b.length === 0 ? 100 : ((2 * equalCount) / (a.length + b.length)) * 100;
  header.push(
    changes.length === 0
      ? "- 결과: 두 문서의 내용이 같습니다(공백 차이 무시)."
      : `- 요약: 변경 ${changes.length}곳 (수정 ${count("수정")}, 추가 ${count("추가")}, 삭제 ${count("삭제")}) · 문단 일치율 ${ratio.toFixed(1)}%`,
  );
  if (changes.length === 0) return header.join("\n");
  header.push("- 표기: [-삭제된 말-]{+추가된 말+}", "");

  // 2) 변경 항목 출력 (앞 문맥 포함)
  const body = [];
  changes.slice(0, maxChanges).forEach((change, index) => {
    const location =
      change.type === "추가"
        ? `수정본 ${where(change.after)}`
        : change.type === "삭제"
          ? `원본 ${where(change.before)}`
          : `원본 ${where(change.before)} → 수정본 ${where(change.after)}`;
    body.push(`[변경 ${index + 1}] ${change.type} · ${location}`);
    // 같은 덩어리의 두 번째 항목부터는 문맥이 같으므로 다시 보여 주지 않는다.
    const sameAnchor = index > 0 && changes[index - 1].anchor === change.anchor;
    if (contextLines > 0 && change.anchor && !sameAnchor) {
      const from = Math.max(0, change.anchor.a - contextLines + 1);
      for (let i = from; i <= change.anchor.a; i += 1) body.push(`    (앞) ${clip(a[i].text, 150)}`);
    }
    if (change.type === "수정") {
      const inline = inlineWordDiff(change.before.text, change.after.text);
      body.push(`  - 원본: ${clip(change.before.text, MAX_SHOW)}`);
      body.push(`  + 수정: ${clip(change.after.text, MAX_SHOW)}`);
      if (inline) body.push(`  ~ 변경: ${clip(inline, MAX_SHOW + 100)}`);
    } else if (change.type === "추가") {
      body.push(`  + ${clip(change.after.text, MAX_SHOW)}`);
    } else {
      body.push(`  - ${clip(change.before.text, MAX_SHOW)}`);
    }
    body.push("");
  });
  if (changes.length > maxChanges) {
    body.push(`…변경 ${changes.length - maxChanges}곳은 생략했습니다(maxChanges를 늘리면 더 볼 수 있습니다).`);
  }
  return [...header, ...body].join("\n").trimEnd();
}

await runPlugin(main);
