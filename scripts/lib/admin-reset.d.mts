/** scripts/lib/admin-reset.mjs 타입 선언 (테스트에서 TypeScript로 불러올 때 사용) */
export interface AdminResetResult {
  admins: { username: string; displayName: string }[];
  sessionsRemoved: number;
  backupFile: string | null;
  /** 최초 설정 화면에서 새 비밀번호를 받을 계정 */
  setupAccount: string;
}

export declare function resetAdminPasswords(databaseFile: string, options?: { now?: Date; backup?: boolean }): Promise<AdminResetResult>;
