/**
 * 작업 폴더 탐색·선택 DTO 스키마
 * =============================================================================
 * 채팅 화면의 "작업 폴더 선택"이 쓰는 API 형식이다.
 *   GET  /api/workspace/folders?path=보고서      → 하위 폴더 목록
 *   POST /api/workspace/folders { parent, name } → 새 폴더 만들기
 * 경로는 모두 사용자 작업 폴더 기준 상대 경로(슬래시 구분)이며, ""는 작업 폴더 자체다.
 */
import { z } from "zod";

/** Windows에서 폴더 이름으로 쓸 수 없는 이름 (CON, PRN, AUX, NUL, COM1~9, LPT1~9) */
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** 새 폴더 이름: 경로 구분자·예약 문자·예약 이름 금지 */
export const folderNameSchema = z
  .string()
  .trim()
  .min(1, "폴더 이름을 입력하세요.")
  .max(100, "폴더 이름은 100자 이하로 입력하세요.")
  .refine((v) => !/[\\/:*?"<>|\u0000-\u001f]/.test(v), '폴더 이름에 \\ / : * ? " < > | 는 쓸 수 없습니다.')
  .refine((v) => v !== "." && v !== ".." && !v.endsWith(".") && !v.endsWith(" "), "폴더 이름이 올바르지 않습니다.")
  .refine((v) => !RESERVED_NAMES.test(v), "Windows 예약 이름은 폴더 이름으로 쓸 수 없습니다.");

/** 상대 경로 입력 (형식만 검사, 실제 범위 검사는 서버의 path-guard가 한다) */
export const workspaceRelativePathSchema = z.string().max(500).default("");

/** GET 쿼리 */
export const listFoldersQuerySchema = z.object({ path: workspaceRelativePathSchema });

/** POST 본문 */
export const createFolderRequestSchema = z.object({
  parent: workspaceRelativePathSchema,
  name: folderNameSchema,
});
export type CreateFolderRequest = z.infer<typeof createFolderRequestSchema>;

/** 폴더 1개 */
export interface WorkspaceFolder {
  name: string;
  /** 작업 폴더 기준 상대 경로 */
  path: string;
}

/** 폴더 목록 응답 */
export interface WorkspaceFolderListing {
  /** 작업 폴더(경로 제한의 최상위) 절대 경로 – 화면 안내용 */
  rootDir: string;
  /** 지금 보고 있는 폴더 (상대 경로, ""는 작업 폴더 자체) */
  path: string;
  /** 상위 폴더 (작업 폴더 자체면 null) */
  parent: string | null;
  folders: WorkspaceFolder[];
  /** 이 폴더 바로 아래 파일 수 */
  fileCount: number;
  /** 폴더가 너무 많아 일부만 보여 줬는지 */
  truncated: boolean;
}
