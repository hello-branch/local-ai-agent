/**
 * WorkspaceService – 작업 폴더 탐색·새 폴더 만들기
 * =============================================================================
 * 채팅 화면에서 "이번 대화의 작업 폴더(경로 제한)"를 고를 수 있도록
 * 사용자 작업 폴더 안의 하위 폴더 목록을 보여 주고, 필요하면 새 폴더를 만든다.
 *
 * 보안
 *   - 모든 경로는 path-guard(resolveWorkspacePath)로 검사한다 → 상위 이동·절대 경로·링크 탈출 차단
 *   - 다중 사용자 모드에서는 자기 개인 폴더(workspaceDir/users/<사용자>) 안만 볼 수 있다.
 *   - 숨김 폴더(.으로 시작)는 목록에서 뺀다.
 *   - 폴더 만들기는 감사 로그에 남긴다.
 */
import fs from "node:fs";
import path from "node:path";
import type { AuthUser } from "@/shared/schemas/auth";
import type { CreateFolderRequest, WorkspaceFolder, WorkspaceFolderListing } from "@/shared/schemas/workspace";
import { AppError } from "../errors";
import type { AuditRepository } from "../repositories/audit-repository";
import { resolveWorkspacePath, toWorkspaceRelative } from "../tools/path-guard";
import { ToolError } from "../tools/tool-error";
import { normalizeWorkDir, workspaceFor } from "../workspace";
import type { ConfigService } from "./config-service";

/** 한 번에 보여 줄 하위 폴더 수 상한 */
const MAX_FOLDERS = 500;

export class WorkspaceService {
  constructor(
    private readonly configService: ConfigService,
    private readonly audit: AuditRepository,
  ) {}

  /** 사용자 작업 폴더(경로 제한 최상위) 절대 경로 */
  private rootOf(user: AuthUser): string {
    const root = workspaceFor(this.configService.get(), this.configService.getPaths().workspaceDir, user).root;
    fs.mkdirSync(root, { recursive: true });
    return root;
  }

  /** 상대 경로 → 작업 폴더 안의 절대 경로 (밖이면 VALIDATION_ERROR) */
  private resolve(root: string, relative: string): string {
    try {
      return resolveWorkspacePath(root, relative || ".");
    } catch (error) {
      if (error instanceof ToolError) throw new AppError("VALIDATION_ERROR", error.message);
      throw error;
    }
  }

  /** 하위 폴더 목록 */
  listFolders(user: AuthUser, relativePath: string): WorkspaceFolderListing {
    const root = this.rootOf(user);
    const current = normalizeWorkDir(relativePath);
    const absolute = this.resolve(root, current);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") throw new AppError("NOT_FOUND", `폴더가 없습니다: ${current || "(작업 폴더)"}`);
      throw new AppError("INTERNAL_ERROR", `폴더를 읽을 수 없습니다: ${(error as Error).message}`);
    }

    const folders: WorkspaceFolder[] = entries
      // 링크·정션은 작업 폴더 밖을 가리킬 수 있어 목록에서 뺀다(path-guard도 실행 시 차단).
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => ({ name: e.name, path: toWorkspaceRelative(root, path.join(absolute, e.name)) }))
      .sort((a, b) => a.name.localeCompare(b.name, "ko"));

    return {
      rootDir: root,
      path: current,
      parent: current ? normalizeWorkDir(path.posix.dirname(current) === "." ? "" : path.posix.dirname(current)) : null,
      folders: folders.slice(0, MAX_FOLDERS),
      fileCount: entries.filter((e) => e.isFile()).length,
      truncated: folders.length > MAX_FOLDERS,
    };
  }

  /** 새 폴더 만들기 → 만든 폴더 정보 */
  createFolder(user: AuthUser, request: CreateFolderRequest): WorkspaceFolder {
    const root = this.rootOf(user);
    const parent = normalizeWorkDir(request.parent);
    const parentAbsolute = this.resolve(root, parent);
    if (!fs.existsSync(parentAbsolute) || !fs.statSync(parentAbsolute).isDirectory()) {
      throw new AppError("NOT_FOUND", `상위 폴더가 없습니다: ${parent || "(작업 폴더)"}`);
    }
    const target = this.resolve(root, parent ? `${parent}/${request.name}` : request.name);
    if (fs.existsSync(target)) throw new AppError("CONFLICT", `이미 같은 이름의 폴더나 파일이 있습니다: ${request.name}`);

    let ok = true;
    try {
      fs.mkdirSync(target);
    } catch (error) {
      ok = false;
      throw new AppError("INTERNAL_ERROR", `폴더를 만들 수 없습니다: ${(error as Error).message}`);
    } finally {
      this.audit.add({
        userId: user.id,
        kind: "tool",
        action: "workspace.mkdir",
        target: toWorkspaceRelative(root, target),
        ok,
        detail: null,
      });
    }
    return { name: request.name, path: toWorkspaceRelative(root, target) };
  }
}
