/**
 * 사용자 작업 공간 결정 (설계서 §3 운영 모드) – [Phase 3]
 * =============================================================================
 *   단일 사용자 모드 : 작업 폴더 전체(paths.workspaceDir)
 *   다중 사용자 모드 : workspaceDir/users/<사용자 이름>/  (개인)
 *                     workspaceDir/shared/              (공용: 모두 읽기, 관리자만 쓰기)
 * 폴더가 없으면 만든다. 사용자 이름은 영문 소문자·숫자·._- 로 제한되어 경로로 안전하다.
 */
import fs from "node:fs";
import path from "node:path";
import type { AuthUser } from "@/shared/schemas/auth";
import type { AgentConfig } from "@/shared/schemas/config";
import { resolveWorkspacePath, type Workspace } from "./tools/path-guard";
import { ToolError } from "./tools/tool-error";

export function workspaceFor(config: AgentConfig, workspaceDir: string, user: AuthUser): Workspace {
  if (config.mode !== "multi") return { root: workspaceDir, sharedRoot: null, sharedWritable: true };
  const root = path.join(workspaceDir, "users", user.username);
  const sharedRoot = path.join(workspaceDir, "shared");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(sharedRoot, { recursive: true });
  return { root, sharedRoot, sharedWritable: user.role === "admin" };
}

/** 사용자 정보가 없는 내부 호출(테스트 등)에서 쓰는 기본 관리자 */
export const SYSTEM_ADMIN: AuthUser = { id: "system", username: "admin", displayName: "관리자", role: "admin" };

// -----------------------------------------------------------------------------
// [Phase 4+] 대화별 작업 폴더 선택 (경로 제한 좁히기)
// -----------------------------------------------------------------------------

/**
 * 사용자가 고른 하위 폴더 경로를 정규화한다. ("", ".", "/" → "" = 작업 폴더 전체)
 * 결과는 슬래시(/) 구분 상대 경로이며 앞뒤 슬래시가 없다.
 */
export function normalizeWorkDir(workDir: string | null | undefined): string {
  return (workDir ?? "")
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/");
}

/**
 * 작업 공간을 사용자가 고른 하위 폴더로 좁힌다.
 *   - workDir이 비어 있으면 그대로 돌려준다.
 *   - workDir은 개인 작업 폴더(root) 안의 "이미 있는 폴더"여야 한다. (상위 이동·링크 탈출은 path-guard가 차단)
 *   - 공용 폴더(shared/)는 그대로 유지한다. (다중 사용자 모드에서 읽기용)
 * 좁힌 뒤에는 모든 Tool·플러그인(LAA_WORKSPACE)이 이 폴더 안에서만 동작한다.
 */
export function narrowWorkspace(workspace: Workspace, workDir: string | null | undefined): Workspace {
  const relative = normalizeWorkDir(workDir);
  if (!relative) return workspace;
  const absolute = resolveWorkspacePath(workspace.root, relative);
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(absolute).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw new ToolError("NOT_FOUND", `선택한 작업 폴더가 없습니다: ${relative} (작업 폴더를 다시 선택하세요)`);
  }
  return { ...workspace, root: absolute };
}
