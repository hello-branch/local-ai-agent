/**
 * 관리자 비밀번호 초기화 (npm run reset:admin → scripts/lib/admin-reset.mjs)
 *   - 백업을 만든 뒤 관리자 비밀번호·잠금·세션만 지우고 일반 사용자는 건드리지 않는다.
 *   - 초기화 뒤 서버 PC(127.0.0.1)에서 최초 관리자 설정이 다시 가능하고, 새 비밀번호로 로그인된다.
 *   - 감사 로그에 남는다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hashPassword } from "@/server/auth/password";
import { AppDatabase } from "@/server/db/database";
import { AuditRepository } from "@/server/repositories/audit-repository";
import { UserRepository } from "@/server/repositories/user-repository";
import { AuthService } from "@/server/services/auth-service";
import { resetAdminPasswords } from "../scripts/lib/admin-reset.mjs";
import { createTestServices, tempDir } from "./helpers";

async function seeded() {
  const file = path.join(tempDir("laa-reset-"), "app.db");
  const database = new AppDatabase(file);
  const users = new UserRepository(database);
  const hash = await hashPassword("old-password-123");
  const base = { passwordHash: hash, dailyTokenQuota: null };
  users.create({ id: "a1", username: "admin", displayName: "관리자", role: "admin", ...base });
  users.create({ id: "a2", username: "boss", displayName: "부관리자", role: "admin", ...base });
  users.create({ id: "u1", username: "kim", displayName: "김철수", role: "user", ...base });
  users.recordLoginFailure("a1", new Date(Date.now() + 600_000).toISOString());
  const session = (id: string, userId: string) => {
    const at = new Date().toISOString();
    users.createSession({ id, userId, ip: "127.0.0.1", createdAt: at, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), lastSeenAt: at });
  };
  session("s-admin", "a1");
  session("s-boss", "a2");
  session("s-user", "u1");
  return { file, database, users };
}

describe("관리자 비밀번호 초기화", () => {
  it("백업 후 관리자 비밀번호·잠금·세션만 지운다", async () => {
    const { file, users } = await seeded();
    const result = await resetAdminPasswords(file, { now: new Date("2026-12-10T12:00:00.000Z") });

    expect(result.admins.map((a) => a.username)).toEqual(["admin", "boss"]);
    expect(result.sessionsRemoved).toBe(2);
    expect(result.setupAccount).toBe("admin");
    expect(result.backupFile && fs.existsSync(result.backupFile)).toBe(true);

    const admin = users.findById("a1")!;
    expect(admin.hasPassword).toBe(false);
    expect(users.findById("a2")!.hasPassword).toBe(false);
    expect(users.findById("u1")!.hasPassword).toBe(true); // 일반 사용자는 그대로
    expect(users.findSession("s-admin")).toBeNull();
    expect(users.findSession("s-user")).not.toBeNull();
  });

  it("초기화 뒤 서버 PC에서 최초 설정을 다시 할 수 있고 새 비밀번호로 로그인된다", async () => {
    const { file, database, users } = await seeded();
    await resetAdminPasswords(file, { backup: false });

    const { configService } = createTestServices({ config: { mode: "multi" } });
    const auth = new AuthService(configService, users, new AuditRepository(database));
    expect(auth.needsSetup()).toBe(true);
    await expect(auth.setupAdmin("관리자", "new-password-456", "192.168.0.50")).rejects.toThrow(); // 다른 PC는 불가
    await auth.setupAdmin("관리자", "new-password-456", "127.0.0.1");
    expect(auth.needsSetup()).toBe(false);
    await expect(auth.login("admin", "new-password-456", "127.0.0.1")).resolves.toMatchObject({ user: { username: "admin" } });
    await expect(auth.login("admin", "old-password-123", "127.0.0.1")).rejects.toThrow();
  });

  it("감사 로그에 남긴다", async () => {
    const { file, database } = await seeded();
    await resetAdminPasswords(file, { backup: false });
    const [latest] = new AuditRepository(database).list({ kind: "auth", limit: 1 });
    expect(latest).toMatchObject({ action: "admin_password_reset_cli", target: "admin,boss", ip: "local-cli" });
  });

  it("DB 파일이 없으면 안내 오류를 낸다", async () => {
    await expect(resetAdminPasswords(path.join(tempDir("laa-reset-"), "none.db"))).rejects.toThrow(/DB 파일이 없습니다/);
  });
});
