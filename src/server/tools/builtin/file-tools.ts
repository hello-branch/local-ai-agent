/**
 * 파일 Tool: list_files, read_file, search_code (설계서 §8.3)
 * =============================================================================
 * 모두 읽기 전용(safe)이며 작업 폴더(paths.workspaceDir) 안에서만 동작한다.
 * 경로는 path-guard.ts의 resolveToolPath()로 반드시 검사한다.
 * [Phase 3] 다중 사용자 모드에서는 사용자 작업 폴더 + "shared/"(공용 폴더, 읽기 전용)를 볼 수 있다.
 *
 * ripgrep 대신 Node.js로 직접 검색한다. (Phase 1: 별도 바이너리 반입 없이 동작)
 * 대신 훑는 파일 수·파일 크기·결과 수에 상한을 두어 큰 폴더에서도 응답이 늦어지지 않게 한다.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { resolveToolPath, toToolRelative } from "../path-guard";
import { ToolError } from "../tool-error";
import { defineTool, type ToolContext } from "../types";
import { RegexWorkerMatcher } from "./regex-worker";
import { readTextFile } from "./text-file";

/** 파일 크기를 읽기 쉬운 문자열로 (예: 1.2 MB) */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 존재하는 경로인지 확인하고 stat을 돌려준다. 없으면 NOT_FOUND */
async function statOrThrow(absolutePath: string, displayPath: string) {
  try {
    return await fs.stat(absolutePath);
  } catch {
    throw new ToolError("NOT_FOUND", `경로가 없습니다: ${displayPath}. list_files로 먼저 위치를 확인하세요.`);
  }
}

/**
 * 폴더를 재귀적으로 훑으며 파일 경로를 하나씩 돌려준다.
 * ignoreDirs(node_modules 등)는 건너뛰고, 중단 신호가 오면 멈춘다.
 */
async function* walkFiles(root: string, context: ToolContext): AsyncGenerator<string> {
  const ignore = new Set(context.config.tools.ignoreDirs);
  const stack = [root];
  while (stack.length > 0) {
    if (context.signal.aborted) return;
    const dir = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // 권한 없는 폴더 등은 건너뜀
    }
    // 이름순으로 정렬해 결과 순서를 일정하게 유지 (스택이므로 역순으로 넣음)
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ignore.has(entry.name)) stack.push(full);
      } else if (entry.isFile()) {
        yield full;
      }
    }
  }
}

// -----------------------------------------------------------------------------
// list_files
// -----------------------------------------------------------------------------

export const listFilesTool = defineTool({
  name: "list_files",
  description:
    "작업 폴더 안의 파일과 하위 폴더 목록을 보여 준다. 어떤 파일이 있는지 모를 때 가장 먼저 사용한다. 경로는 작업 폴더 기준 상대 경로이다.",
  riskLevel: "safe",
  inputSchema: z.object({
    path: z.string().default(".").describe("조회할 폴더(작업 폴더 기준). 생략하면 작업 폴더 최상위"),
    recursive: z.boolean().default(false).describe("true면 하위 폴더의 파일까지 모두 나열"),
    maxEntries: z.number().int().min(1).max(1000).default(200).describe("최대 표시 개수"),
  }),
  async execute({ path: userPath, recursive, maxEntries }, context) {
    const target = resolveToolPath(context.workspace, userPath);
    const stat = await statOrThrow(target, userPath);
    if (!stat.isDirectory()) {
      throw new ToolError("INVALID_ARGUMENTS", `폴더가 아니라 파일입니다: ${userPath}. 파일 내용은 read_file을 사용하세요.`);
    }

    const lines: string[] = [];
    let truncated = false;

    if (recursive) {
      for await (const file of walkFiles(target, context)) {
        if (lines.length >= maxEntries) {
          truncated = true;
          break;
        }
        const size = (await fs.stat(file)).size;
        lines.push(`[파일] ${toToolRelative(context.workspace, file)} (${formatBytes(size)})`);
      }
    } else {
      const ignore = new Set(context.config.tools.ignoreDirs);
      const entries = (await fs.readdir(target, { withFileTypes: true }))
        .filter((e) => !(e.isDirectory() && ignore.has(e.name)))
        // 폴더 먼저, 그다음 이름순
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (lines.length >= maxEntries) {
          truncated = true;
          break;
        }
        const full = path.join(target, entry.name);
        const relative = toToolRelative(context.workspace, full);
        if (entry.isDirectory()) {
          lines.push(`[폴더] ${relative}/`);
        } else {
          lines.push(`[파일] ${relative} (${formatBytes((await fs.stat(full)).size)})`);
        }
      }
    }

    // 작업 폴더 최상위를 볼 때는 공용 폴더가 있다는 것을 알려 준다.
    if (context.workspace.sharedRoot && toToolRelative(context.workspace, target) === ".") {
      lines.unshift(`[폴더] shared/ (공용 폴더${context.workspace.sharedWritable ? "" : ", 읽기 전용"})`);
    }
    if (lines.length === 0) return `${userPath} 폴더가 비어 있습니다.`;
    const header = `작업 폴더 기준 경로: ${toToolRelative(context.workspace, target)}`;
    const footer = truncated ? `\n… 최대 ${maxEntries}개까지만 표시했습니다. 더 좁은 경로를 지정하세요.` : "";
    return `${header}\n${lines.join("\n")}${footer}`;
  },
});

// -----------------------------------------------------------------------------
// read_file
// -----------------------------------------------------------------------------

export const readFileTool = defineTool({
  name: "read_file",
  description:
    "작업 폴더 안의 텍스트 파일(코드, 문서, 로그, CSV 등) 내용을 줄 번호와 함께 읽는다. 큰 파일은 startLine/endLine으로 필요한 부분만 읽는다. UTF-8과 CP949(EUC-KR) 인코딩을 자동으로 처리한다.",
  riskLevel: "safe",
  inputSchema: z
    .object({
      path: z.string().min(1).describe("읽을 파일 경로(작업 폴더 기준)"),
      startLine: z.number().int().min(1).optional().describe("읽기 시작 줄 번호(1부터)"),
      endLine: z.number().int().min(1).optional().describe("읽기 끝 줄 번호(포함)"),
    })
    .refine((v) => v.startLine === undefined || v.endLine === undefined || v.startLine <= v.endLine, {
      message: "startLine은 endLine보다 클 수 없습니다.",
    }),
  async execute({ path: userPath, startLine, endLine }, context) {
    const target = resolveToolPath(context.workspace, userPath);
    const stat = await statOrThrow(target, userPath);
    if (stat.isDirectory()) {
      throw new ToolError("INVALID_ARGUMENTS", `파일이 아니라 폴더입니다: ${userPath}. 목록은 list_files를 사용하세요.`);
    }
    const maxBytes = context.config.tools.maxReadFileBytes;
    if (stat.size > maxBytes) {
      throw new ToolError(
        "TOO_LARGE",
        `파일이 너무 큽니다(${formatBytes(stat.size)}, 최대 ${formatBytes(maxBytes)}). 데이터 파일이면 describe_data/query_data를, 코드면 search_code를 사용하세요.`,
      );
    }

    const decoded = await readTextFile(target);
    if (!decoded) {
      throw new ToolError("UNSUPPORTED", `바이너리 파일은 읽을 수 없습니다: ${userPath}`);
    }

    const allLines = decoded.text.split(/\r?\n/);
    const from = startLine ?? 1;
    const to = Math.min(endLine ?? allLines.length, allLines.length);
    if (from > allLines.length) {
      throw new ToolError("INVALID_ARGUMENTS", `파일은 ${allLines.length}줄입니다. startLine(${from})이 너무 큽니다.`);
    }
    // 줄 번호 폭을 맞춰 코드 위치를 정확히 말할 수 있게 한다.
    const width = String(to).length;
    const body = allLines
      .slice(from - 1, to)
      .map((line, i) => `${String(from + i).padStart(width, " ")}│ ${line}`)
      .join("\n");

    return `파일: ${toToolRelative(context.workspace, target)} (총 ${allLines.length}줄, ${decoded.encoding}, ${from}~${to}줄 표시)\n${body}`;
  },
});

// -----------------------------------------------------------------------------
// search_code
// -----------------------------------------------------------------------------

/** "*.ts", "src/**\/*.tsx" 같은 간단한 glob을 정규식으로 변환 */
function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.*/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  // 슬래시가 없는 패턴(예: *.ts)은 파일 이름에만 맞춘다.
  return glob.includes("/") ? new RegExp(`^${escaped}$`, "i") : new RegExp(`(?:^|/)${escaped}$`, "i");
}

/** 모델이 줄 수 있는 정규식 최대 길이 (긴 패턴일수록 역추적 위험이 커지고 의도도 불분명해진다) */
const MAX_REGEX_LENGTH = 200;

/**
 * 정규식 검사 마감 시간(ms). Tool 타임아웃보다 조금 먼저 끝내
 * ToolService의 일반 TIMEOUT 대신 "정규식이 원인"이라는 구체적인 오류를 돌려준다.
 */
function regexBudgetMs(timeoutSec: number): number {
  return Math.max(200, Math.floor(timeoutSec * 1_000 * 0.8));
}

export const searchCodeTool = defineTool({
  name: "search_code",
  description:
    "작업 폴더 안 파일들의 내용에서 문자열(또는 정규식)을 찾아 '파일:줄번호: 내용' 형식으로 보여 준다. 함수·변수 정의 위치나 특정 문구가 쓰인 곳을 찾을 때 사용한다.",
  riskLevel: "safe",
  inputSchema: z.object({
    query: z.string().min(1).max(500).describe("찾을 문자열 또는 정규식"),
    isRegex: z.boolean().default(false).describe("true면 query를 정규식으로 해석"),
    caseSensitive: z.boolean().default(false).describe("대소문자 구분 여부"),
    path: z.string().default(".").describe("검색할 폴더(작업 폴더 기준)"),
    glob: z.string().max(200).optional().describe("파일 이름 필터. 예: *.ts, src/**/*.tsx"),
  }),
  async execute({ query, isRegex, caseSensitive, path: userPath, glob }, context) {
    const root = resolveToolPath(context.workspace, userPath);
    const stat = await statOrThrow(root, userPath);
    if (!stat.isDirectory()) {
      throw new ToolError("INVALID_ARGUMENTS", `폴더 경로를 지정하세요: ${userPath}`);
    }

    if (isRegex && query.length > MAX_REGEX_LENGTH) {
      throw new ToolError("INVALID_ARGUMENTS", `정규식이 너무 깁니다(최대 ${MAX_REGEX_LENGTH}자). 더 짧은 패턴을 사용하세요.`);
    }
    const flags = caseSensitive ? "" : "i";
    let pattern: RegExp;
    try {
      // 일반 문자열 검색은 특수 문자를 이스케이프한 정규식이라 역추적이 없어 메인 스레드에서 실행해도 안전하다.
      const source = isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // 문법 검사(컴파일)만 메인 스레드에서 한다. 컴파일은 입력 길이에 비례해 빠르게 끝난다.
      pattern = new RegExp(source, flags);
    } catch (error) {
      throw new ToolError("INVALID_ARGUMENTS", `정규식 오류: ${(error as Error).message}`);
    }
    const fileFilter = glob ? globToRegExp(glob) : null;
    const { searchMaxFiles, searchMaxResults, maxReadFileBytes, timeoutSec } = context.config.tools;
    // 모델이 준 정규식은 별도 스레드에서 검사하고, 시간 초과·중단 시 강제 종료한다. (ReDoS 방어)
    const matcher = isRegex
      ? new RegexWorkerMatcher(pattern.source, flags, Date.now() + regexBudgetMs(timeoutSec), context.signal)
      : null;

    const results: string[] = [];
    let scanned = 0;
    let limitReached = false;

    try {
      for await (const file of walkFiles(root, context)) {
        const relative = toToolRelative(context.workspace, file);
        if (fileFilter && !fileFilter.test(relative)) continue;
        if (scanned >= searchMaxFiles) {
          limitReached = true;
          break;
        }
        scanned += 1;

        const size = (await fs.stat(file)).size;
        if (size > maxReadFileBytes) continue; // 큰 파일은 건너뜀
        const decoded = await readTextFile(file).catch(() => null);
        if (!decoded) continue; // 바이너리·읽기 실패

        const lines = decoded.text.split(/\r?\n/);
        const limit = searchMaxResults - results.length;
        const matched = matcher
          ? await matcher.match(lines, limit)
          : lines.flatMap((line, i) => (pattern.test(line) ? [i] : [])).slice(0, limit);
        for (const i of matched) {
          // 한 줄이 너무 길면(압축된 JS 등) 잘라서 보여 준다.
          const text = lines[i]!.trim();
          results.push(`${relative}:${i + 1}: ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`);
        }
        if (results.length >= searchMaxResults) {
          limitReached = true;
          break;
        }
      }
    } finally {
      matcher?.dispose();
    }

    if (results.length === 0) {
      return `'${query}'와 일치하는 내용이 없습니다. (파일 ${scanned}개 검색)`;
    }
    const footer = limitReached ? `\n… 결과 또는 검색 파일 수 상한에 도달했습니다. 경로나 glob으로 범위를 좁히세요.` : "";
    return `검색 결과 ${results.length}건 (파일 ${scanned}개 검색)\n${results.join("\n")}${footer}`;
  },
});
