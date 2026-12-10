/**
 * 관리자 비밀번호 초기화 (scripts/reset-admin-password.mjs → npm run reset:admin)
 * =============================================================================
 * 관리자가 한 명뿐인데 비밀번호를 잊은 경우를 위한 복구 도구.
 *
 * 하는 일 (한 트랜잭션)
 *   1) DB 백업: 같은 폴더의 backups/app-before-admin-reset-<시각>.db (VACUUM INTO, WAL 모드에서도 일관된 사본)
 *   2) 모든 관리자 계정의 비밀번호를 비우고 로그인 실패 횟수·잠금을 해제
 *   3) 관리자 계정의 로그인 세션을 모두 삭제 (기존 브라우저 로그인 무효화)
 *   4) 감사 로그에 기록 (kind=auth, action=admin_password_reset_cli)
 *
 * 그 결과 "비밀번호가 설정된 활성 관리자가 없음" 상태가 되어, 서버 PC(127.0.0.1)의 /login에서
 * 최초 관리자 설정 화면이 다시 열린다(AuthService.needsSetup / setupAdmin).
 * 새 비밀번호는 admin 계정(없으면 첫 관리자)에 설정된다. 다른 관리자는 관리 → 사용자에서 다시 정한다.
 *
 * 폐쇄망 반입본에는 프로젝트 node_modules가 없으므로 Node 기본 모듈만 쓴다.
 */
import fs from "node:fs";
import path from "node:path";

/** 최초 설정 때 비밀번호를 받는 기본 관리자 이름 (src/server/services/auth-service.ts DEFAULT_ADMIN_USERNAME) */
const DEFAULT_ADMIN_USERNAME = "admin";

const quoteSql = (value) => `'${value.replace(/'/g, "''")}'`;

/**
 * 관리자 비밀번호를 초기화한다.
 * @param {string} databaseFile DB 파일 절대 경로
 * @param {{ now?: Date, backup?: boolean }} [options]
 * @returns {Promise<{ admins: { username: string, displayName: string }[], sessionsRemoved: number, backupFile: string | null, setupAccount: string }>}
 */
export async function resetAdminPasswords(databaseFile, options = {}) {
  const now = options.now ?? new Date();
  if (!fs.existsSync(databaseFile)) {
    throw new Error(`DB 파일이 없습니다: ${databaseFile}\n  서버를 한 번도 실행하지 않았다면 초기화할 관리자도 없습니다.`);
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(databaseFile);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    const hasUsers = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
    if (!hasUsers) throw new Error("users 테이블이 없습니다. 다중 사용자 기능이 있는 버전의 DB인지 확인하세요.");

    const admins = db
      .prepare("SELECT id, username, display_name, disabled FROM users WHERE role = 'admin' ORDER BY created_at")
      .all();
    if (admins.length === 0) throw new Error("관리자 계정이 없습니다. 서버를 시작하면 기본 관리자(admin)가 자동으로 만들어집니다.");

    // 최초 설정에서 비밀번호를 받을 계정 (AuthService.localAdmin과 같은 규칙)
    const setupTarget =
      admins.find((a) => a.username === DEFAULT_ADMIN_USERNAME) ?? admins.find((a) => Number(a.disabled) === 0) ?? admins[0];

    // 1) 백업
    let backupFile = null;
    if (options.backup !== false) {
      const dir = path.join(path.dirname(databaseFile), "backups");
      fs.mkdirSync(dir, { recursive: true });
      const stamp = now.toISOString().replace(/[:.]/g, "-");
      backupFile = path.join(dir, `${path.basename(databaseFile, ".db")}-before-admin-reset-${stamp}.db`);
      db.exec(`VACUUM INTO ${quoteSql(backupFile)}`);
    }

    // 2)~4) 한 트랜잭션
    let sessionsRemoved = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE users SET password_hash = NULL, failed_attempts = 0, locked_until = NULL WHERE role = 'admin'").run();
      // 비활성 관리자만 남아 있으면 최초 설정 대상을 다시 활성화한다(설정 화면에서 로그인할 수 있도록).
      db.prepare("UPDATE users SET disabled = 0 WHERE id = ?").run(setupTarget.id);
      const hasSessions = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get();
      if (hasSessions) {
        sessionsRemoved = Number(
          db.prepare("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE role = 'admin')").run().changes,
        );
      }
      const hasAudit = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_logs'").get();
      if (hasAudit) {
        db.prepare(
          "INSERT INTO audit_logs (at, user_id, kind, action, target, ok, detail, run_id, ip) VALUES (?, NULL, 'auth', 'admin_password_reset_cli', ?, 1, ?, NULL, 'local-cli')",
        ).run(
          now.toISOString(),
          admins.map((a) => a.username).join(","),
          JSON.stringify({ admins: admins.map((a) => a.username), sessionsRemoved, backupFile, setupAccount: setupTarget.username }),
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    return {
      admins: admins.map((a) => ({ username: String(a.username), displayName: String(a.display_name) })),
      sessionsRemoved,
      backupFile,
      setupAccount: String(setupTarget.username),
    };
  } finally {
    db.close();
  }
}
