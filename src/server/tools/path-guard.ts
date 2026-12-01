/**
 * 작업 폴더 경로 보안 검사 (설계서 §8.5 경로 탈출 방지)
 * =============================================================================
 * 모델이 Tool 인자로 넘긴 경로는 신뢰하지 않는다.
 * "../../Windows/System32" 같은 상위 폴더 이동이나 절대 경로, 심볼릭 링크·정션을 이용해
 * 작업 폴더(paths.workspaceDir) 밖의 파일에 접근하는 것을 막는다.
 *
 * 검사 단계
 *   1) 작업 폴더 기준으로 경로를 합친 뒤 정규화 (path.resolve)
 *   2) 작업 폴더와의 상대 경로가 ".."로 시작하거나 다른 드라이브면 거부
 *   3) 실제 경로(fs.realpath, 링크를 따라간 최종 위치)로 한 번 더 같은 검사
 *      → 작업 폴더 안에 있는 링크가 바깥을 가리키는 경우를 차단
 *
 * Windows는 경로 대소문자를 구분하지 않으므로 path.relative(win32)의 대소문자 무시 비교를 그대로 쓴다.
 */
import fs from "node:fs";
import path from "node:path";
import { ToolError } from "./tool-error";

/** child가 root 안(같거나 하위)에 있는지 확인 */
function isInside(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * 존재하는 가장 가까운 상위 경로의 실제 경로를 구한다.
 * (아직 없는 파일 경로도 검사할 수 있도록 – Phase 2의 write_file 대비)
 */
function realpathOfExistingAncestor(target: string): string {
  let current = target;
  const rest: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break; // 드라이브 루트까지 올라감
    rest.unshift(path.basename(current));
    current = parent;
  }
  const real = fs.existsSync(current) ? fs.realpathSync.native(current) : current;
  return path.join(real, ...rest);
}

/**
 * 사용자(모델)가 준 경로를 작업 폴더 안의 안전한 절대 경로로 바꾼다.
 * 작업 폴더 밖이면 ToolError(PATH_OUTSIDE_WORKSPACE)를 던진다.
 *
 * @param workspaceRoot 작업 폴더 절대 경로
 * @param userPath      모델이 준 경로 (작업 폴더 기준 상대 경로 권장, "."은 작업 폴더 자체)
 */
export function resolveWorkspacePath(workspaceRoot: string, userPath: string): string {
  const root = path.resolve(workspaceRoot);
  // 모델이 "/data.csv"처럼 앞에 슬래시를 붙이는 경우가 많아, 작업 폴더 기준 상대 경로로 해석한다.
  const cleaned = userPath.trim().replace(/^[/\\]+/, "") || ".";
  const candidate = path.resolve(root, cleaned);

  if (!isInside(root, candidate)) {
    throw new ToolError("PATH_OUTSIDE_WORKSPACE", `작업 폴더 밖의 경로는 사용할 수 없습니다: ${userPath}`);
  }

  // 링크·정션을 따라간 실제 위치도 작업 폴더 안이어야 한다.
  const realRoot = fs.existsSync(root) ? fs.realpathSync.native(root) : root;
  const realCandidate = realpathOfExistingAncestor(candidate);
  if (!isInside(realRoot, realCandidate)) {
    throw new ToolError("PATH_OUTSIDE_WORKSPACE", `링크를 통해 작업 폴더 밖을 가리키는 경로입니다: ${userPath}`);
  }
  return candidate;
}

/** 절대 경로를 작업 폴더 기준 상대 경로(슬래시 구분)로 바꾼다. (모델에게 보여 줄 때 사용) */
export function toWorkspaceRelative(workspaceRoot: string, absolutePath: string): string {
  const relative = path.relative(path.resolve(workspaceRoot), absolutePath);
  return relative === "" ? "." : relative.split(path.sep).join("/");
}

// -----------------------------------------------------------------------------
// [Phase 3] 사용자별 작업 폴더 + 공용 폴더
// -----------------------------------------------------------------------------

/**
 * Tool이 보는 작업 공간
 *   - root        : 사용자 작업 폴더 (단일 모드: workspaceDir / 다중 모드: workspaceDir/users/<사용자>)
 *   - sharedRoot  : 공용 폴더 (다중 모드: workspaceDir/shared). 모델에게는 "shared/…" 경로로 보인다.
 *   - sharedWritable : 공용 폴더에 쓸 수 있는지 (관리자만)
 */
export interface Workspace {
  root: string;
  sharedRoot: string | null;
  sharedWritable: boolean;
}

/** 공용 폴더를 가리키는 경로 접두어 */
export const SHARED_PREFIX = "shared";

/** "shared/…" 경로인지 확인하고 나머지 부분을 돌려준다. */
function splitShared(userPath: string): string | null {
  const cleaned = userPath.trim().replace(/^[/\\]+/, "");
  const match = /^shared(?:[/\\](.*))?$/i.exec(cleaned);
  return match ? (match[1] ?? "") || "." : null;
}

/**
 * Tool 경로 해석: "shared/…"는 공용 폴더, 그 밖은 사용자 작업 폴더 기준.
 * @param write 쓰기 작업이면 true (공용 폴더는 sharedWritable일 때만 허용)
 */
export function resolveToolPath(workspace: Workspace | string, userPath: string, options: { write?: boolean } = {}): string {
  if (typeof workspace === "string") return resolveWorkspacePath(workspace, userPath);
  const sharedPart = workspace.sharedRoot ? splitShared(userPath) : null;
  if (sharedPart !== null && workspace.sharedRoot) {
    if (options.write && !workspace.sharedWritable) {
      throw new ToolError("PATH_OUTSIDE_WORKSPACE", "공용 폴더(shared/)는 읽기 전용입니다. 개인 작업 폴더에 저장하세요.");
    }
    return resolveWorkspacePath(workspace.sharedRoot, sharedPart);
  }
  return resolveWorkspacePath(workspace.root, userPath);
}

/** 절대 경로 → 모델에게 보여 줄 경로 (공용 폴더면 "shared/…") */
export function toToolRelative(workspace: Workspace | string, absolutePath: string): string {
  if (typeof workspace === "string") return toWorkspaceRelative(workspace, absolutePath);
  if (workspace.sharedRoot) {
    const relative = path.relative(path.resolve(workspace.sharedRoot), absolutePath);
    if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
      return relative === "" ? SHARED_PREFIX : `${SHARED_PREFIX}/${relative.split(path.sep).join("/")}`;
    }
  }
  return toWorkspaceRelative(workspace.root, absolutePath);
}
