/**
 * 쓰기 Tool: propose_patch, write_file (설계서 §8.3, 위험도 moderate)
 * =============================================================================
 * 파일을 바꾸는 Tool은 반드시 사용자 승인을 거친다. (approval.fileWrite = "deny"면 사용 불가)
 *
 * propose_patch – 기존 파일 수정
 *   [설계 변경] 작은 모델은 줄 번호가 필요한 unified diff를 정확히 만들지 못하는 경우가 많아,
 *   "바꿀 원문(oldText) → 새 내용(newText)" 목록을 받는 방식으로 구현했다.
 *   - oldText는 파일에서 정확히 한 번만 나와야 한다(모호하면 오류로 돌려보내 다시 지정하게 함).
 *   - 서버가 변경 결과로 unified diff를 만들어 승인 화면에 보여 준다.
 *   - 승인 후 적용 직전에 파일이 그 사이 바뀌지 않았는지 해시로 확인한다.
 *
 * write_file – 새 파일 생성 또는 덮어쓰기 (overwrite=true일 때만)
 *
 * 공통: 기존 파일을 바꾸기 전에 data/backups/<시각>/<경로>에 원본을 보관한다.
 *       UTF-8 BOM은 유지하고, CP949(EUC-KR)·UTF-16 파일은 인코딩 손상을 막기 위해 수정하지 않는다.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import { z } from "zod";
import { resolveToolPath, toToolRelative } from "../path-guard";
import { ToolError } from "../tool-error";
import { decodeText, looksBinary } from "../builtin/text-file";
import { defineTool, type ToolContext } from "../types";

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** 쓰기 Tool 사용 가능 여부 (설정 approval.fileWrite) */
const writeAllowed = (config: ToolContext["config"]) => config.approval.fileWrite === "ask";

/** 텍스트 파일 읽기 (수정용): 바이너리·CP949·큰 파일은 거부 */
async function readEditable(absolute: string, display: string, maxBytes: number) {
  let raw: Buffer;
  try {
    raw = await fs.readFile(absolute);
  } catch {
    throw new ToolError("NOT_FOUND", `파일이 없습니다: ${display}. 새 파일은 write_file을 사용하세요.`);
  }
  if (raw.length > maxBytes) throw new ToolError("TOO_LARGE", `수정하기에 너무 큰 파일입니다: ${display}`);
  if (looksBinary(raw)) throw new ToolError("UNSUPPORTED", `바이너리 파일은 수정할 수 없습니다: ${display}`);
  const decoded = decodeText(raw);
  if (decoded.encoding !== "utf-8") {
    const label = decoded.encoding === "euc-kr" ? "CP949(EUC-KR)" : decoded.encoding.toUpperCase();
    throw new ToolError("UNSUPPORTED", `${label} 파일은 인코딩 손상을 막기 위해 수정하지 않습니다(UTF-8만 수정 가능): ${display}`);
  }
  return { raw, text: decoded.text, hasBom: raw.subarray(0, 3).equals(UTF8_BOM) };
}

/** 원본 백업: backupsDir/<YYYYMMDD-HHmmss-xxxx>/<작업 폴더 기준 경로> */
async function backup(context: ToolContext, absolute: string): Promise<string> {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "-",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
  ].join("");
  const relative = toToolRelative(context.workspace, absolute);
  const target = path.join(context.paths.backupsDir, `${stamp}-${randomBytes(2).toString("hex")}`, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(absolute, target);
  return target;
}

/** unified diff (승인 화면 표시용) */
function makeDiff(relative: string, before: string, after: string): string {
  return createTwoFilesPatch(`a/${relative}`, `b/${relative}`, before, after, "", "", { context: 3 });
}

// -----------------------------------------------------------------------------
// propose_patch
// -----------------------------------------------------------------------------

interface PatchState {
  absolute: string;
  relative: string;
  /** 준비 시점 파일 해시 (적용 직전 변경 여부 확인) */
  originalHash: string;
  updated: string;
  hasBom: boolean;
}

export const proposePatchTool = defineTool({
  name: "propose_patch",
  description:
    "작업 폴더의 기존 텍스트 파일을 수정한다. edits에 '바꿀 원문(oldText)'과 '새 내용(newText)'을 적는다. oldText는 파일에서 정확히 한 번만 나오는 부분을 공백까지 그대로 복사한다(먼저 read_file로 확인). 사용자가 변경 내용을 확인하고 승인해야 적용된다.",
  riskLevel: "moderate",
  isAvailable: writeAllowed,
  inputSchema: z.object({
    path: z.string().min(1).describe("수정할 파일 경로(작업 폴더 기준)"),
    edits: z
      .array(
        z.object({
          oldText: z.string().min(1).describe("바꿀 원문 (파일에 정확히 한 번 나와야 함)"),
          newText: z.string().describe("새 내용 (빈 문자열이면 삭제)"),
        }),
      )
      .min(1)
      .max(20),
    reason: z.string().max(500).optional().describe("수정 이유 (승인 화면에 표시)"),
  }),
  async prepare({ path: userPath, edits, reason }, context) {
    const absolute = resolveToolPath(context.workspace, userPath, { write: true });
    const relative = toToolRelative(context.workspace, absolute);
    const { raw, text, hasBom } = await readEditable(absolute, userPath, context.config.tools.maxReadFileBytes);

    // 줄바꿈 차이(CRLF/LF)로 일치하지 않는 문제를 막기 위해 파일의 줄바꿈 방식에 맞춘다.
    const usesCrlf = text.includes("\r\n");
    const normalize = (s: string) => (usesCrlf ? s.replace(/\r?\n/g, "\r\n") : s.replace(/\r\n/g, "\n"));

    let updated = text;
    edits.forEach((edit, index) => {
      const oldText = normalize(edit.oldText);
      const count = updated.split(oldText).length - 1;
      if (count === 0) {
        throw new ToolError("INVALID_ARGUMENTS", `edits[${index}].oldText를 파일에서 찾을 수 없습니다. read_file로 원문을 다시 확인하고 공백·줄바꿈까지 그대로 복사하세요.`);
      }
      if (count > 1) {
        throw new ToolError("INVALID_ARGUMENTS", `edits[${index}].oldText가 파일에 ${count}번 나옵니다. 앞뒤 줄을 더 포함해 한 곳만 가리키게 하세요.`);
      }
      updated = updated.replace(oldText, () => normalize(edit.newText));
    });
    if (updated === text) throw new ToolError("INVALID_ARGUMENTS", "변경 내용이 없습니다.");

    const state: PatchState = { absolute, relative, originalHash: sha256(raw), updated, hasBom };
    return {
      type: "approval",
      state,
      approval: {
        title: `파일 수정: ${relative}`,
        kind: "diff",
        detail: makeDiff(relative, text, updated),
        reason: reason ?? null,
        ruleId: null,
        // 파일 수정은 내용이 매번 다르므로 세션 단위 자동 허용을 제공하지 않는다.
        allowSessionScope: false,
        grantKey: null,
      },
    };
  },
  async execute(_input, context, state) {
    // 승인을 기다리는 동안 파일이 바뀌었으면 적용하지 않는다(다른 편집 덮어쓰기 방지).
    const current = await fs.readFile(state.absolute);
    if (sha256(current) !== state.originalHash) {
      throw new ToolError("EXECUTION_ERROR", "승인을 기다리는 동안 파일이 변경되어 적용하지 않았습니다. 다시 읽고 수정안을 만드세요.");
    }
    const backupPath = await backup(context, state.absolute);
    const body = Buffer.from(state.updated, "utf8");
    await fs.writeFile(state.absolute, state.hasBom ? Buffer.concat([UTF8_BOM, body]) : body);
    return `수정을 적용했습니다: ${state.relative} (원본 백업: ${path.relative(context.paths.backupsDir, backupPath)})`;
  },
});

// -----------------------------------------------------------------------------
// write_file
// -----------------------------------------------------------------------------

interface WriteState {
  absolute: string;
  relative: string;
  exists: boolean;
  originalHash: string | null;
}

/** 새 파일 내용 미리보기 최대 글자 수 */
const PREVIEW_CHARS = 4_000;

export const writeFileTool = defineTool({
  name: "write_file",
  description:
    "작업 폴더에 텍스트 파일을 새로 만든다(결과 보고서, 변환한 CSV 등). 이미 있는 파일은 overwrite=true일 때만 덮어쓴다. 기존 파일 일부 수정은 propose_patch를 사용한다. 사용자 승인 후 저장된다.",
  riskLevel: "moderate",
  isAvailable: writeAllowed,
  inputSchema: z.object({
    path: z.string().min(1).describe("저장할 파일 경로(작업 폴더 기준). 예: reports/summary.md"),
    content: z.string().max(1_000_000).describe("파일 내용 (UTF-8)"),
    overwrite: z.boolean().default(false).describe("이미 있는 파일을 덮어쓸지"),
    reason: z.string().max(500).optional().describe("저장 이유 (승인 화면에 표시)"),
  }),
  async prepare({ path: userPath, content, overwrite, reason }, context) {
    const absolute = resolveToolPath(context.workspace, userPath, { write: true });
    const relative = toToolRelative(context.workspace, absolute);
    const stat = await fs.stat(absolute).catch(() => null);
    if (stat?.isDirectory()) throw new ToolError("INVALID_ARGUMENTS", `폴더 경로입니다: ${userPath}`);

    let detail: string;
    let originalHash: string | null = null;
    if (stat) {
      if (!overwrite) {
        throw new ToolError("INVALID_ARGUMENTS", `이미 있는 파일입니다: ${userPath}. 덮어쓰려면 overwrite=true, 일부 수정은 propose_patch를 사용하세요.`);
      }
      const { raw, text } = await readEditable(absolute, userPath, context.config.tools.maxReadFileBytes);
      originalHash = sha256(raw);
      detail = makeDiff(relative, text, content);
    } else {
      detail = content.length > PREVIEW_CHARS ? `${content.slice(0, PREVIEW_CHARS)}\n…(총 ${content.length}자 중 앞부분)` : content;
    }

    return {
      type: "approval",
      state: { absolute, relative, exists: Boolean(stat), originalHash } satisfies WriteState,
      approval: {
        title: stat ? `파일 덮어쓰기: ${relative}` : `새 파일 만들기: ${relative}`,
        kind: stat ? "diff" : "text",
        detail,
        reason: reason ?? null,
        ruleId: null,
        allowSessionScope: false,
        grantKey: null,
      },
    };
  },
  async execute({ content }, context, state) {
    let note = "";
    if (state.exists) {
      const current = await fs.readFile(state.absolute).catch(() => null);
      if (!current || sha256(current) !== state.originalHash) {
        throw new ToolError("EXECUTION_ERROR", "승인을 기다리는 동안 파일이 변경되어 저장하지 않았습니다.");
      }
      note = ` (원본 백업: ${path.relative(context.paths.backupsDir, await backup(context, state.absolute))})`;
    } else if (await fs.stat(state.absolute).catch(() => null)) {
      throw new ToolError("EXECUTION_ERROR", "승인을 기다리는 동안 같은 이름의 파일이 생겨 저장하지 않았습니다.");
    }
    await fs.mkdir(path.dirname(state.absolute), { recursive: true });
    await fs.writeFile(state.absolute, content, "utf8");
    return `파일을 저장했습니다: ${state.relative} (${content.length.toLocaleString("ko-KR")}자)${note}`;
  },
});
