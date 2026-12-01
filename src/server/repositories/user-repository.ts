/**
 * UserRepository – 사용자·세션·API 키 저장소 (SQLite) – [Phase 3]
 * =============================================================================
 * 비밀 값은 원문을 저장하지 않는다.
 *   - 비밀번호   : scrypt 해시 (AuthService)
 *   - 세션 토큰  : SHA-256 해시를 세션 ID로 저장 (원문은 브라우저 쿠키에만)
 *   - API 키     : SHA-256 해시 (원문은 발급 시 한 번만 표시)
 */
import type { ApiKeyInfo, ApiKeyScope, AuthUser, UserInfo, UserRole } from "@/shared/schemas/auth";
import type { AppDatabase } from "../db/database";

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string | null;
  role: UserRole;
  disabled: number;
  failed_attempts: number;
  locked_until: string | null;
  daily_token_quota: number | null;
  created_at: string;
  last_login_at: string | null;
}

/** 인증 처리용 내부 사용자 정보 (해시 포함) */
export interface StoredUser extends UserInfo {
  passwordHash: string | null;
  failedAttempts: number;
}

interface SessionRow {
  id: string;
  user_id: string;
  ip: string | null;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
}

export interface StoredSession {
  id: string;
  userId: string;
  ip: string | null;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
}

interface ApiKeyRow {
  id: string;
  user_id: string;
  username: string;
  name: string;
  key_hash: string;
  prefix: string;
  scopes: string;
  expires_at: string;
  created_at: string;
  last_used_at: string | null;
  last_used_ip: string | null;
  revoked_at: string | null;
}

const toUser = (row: UserRow): StoredUser => ({
  id: row.id,
  username: row.username,
  displayName: row.display_name,
  role: row.role,
  disabled: Number(row.disabled) === 1,
  hasPassword: row.password_hash !== null,
  dailyTokenQuota: row.daily_token_quota === null ? null : Number(row.daily_token_quota),
  lockedUntil: row.locked_until,
  createdAt: row.created_at,
  lastLoginAt: row.last_login_at,
  passwordHash: row.password_hash,
  failedAttempts: Number(row.failed_attempts),
});

const toApiKey = (row: ApiKeyRow): ApiKeyInfo => ({
  id: row.id,
  userId: row.user_id,
  username: row.username,
  name: row.name,
  prefix: row.prefix,
  scopes: JSON.parse(row.scopes) as ApiKeyScope[],
  expiresAt: row.expires_at,
  createdAt: row.created_at,
  lastUsedAt: row.last_used_at,
  lastUsedIp: row.last_used_ip,
  revokedAt: row.revoked_at,
});

/** 외부 노출용: 해시 등 내부 필드 제거 */
export function publicUser(user: StoredUser): UserInfo {
  const { passwordHash: _hash, failedAttempts: _failed, ...info } = user;
  return info;
}

/** 인증 사용자 (서비스·Tool에 넘기는 최소 정보) */
export function toAuthUser(user: Pick<UserInfo, "id" | "username" | "displayName" | "role">): AuthUser {
  return { id: user.id, username: user.username, displayName: user.displayName, role: user.role };
}

export class UserRepository {
  constructor(private readonly database: AppDatabase) {}

  private get db() {
    return this.database.db;
  }

  /** DB 접근 (트랜잭션 등) */
  transaction<T>(fn: () => T): T {
    return this.database.transaction(fn);
  }

  // ---------------------------------------------------------------------------
  // 사용자
  // ---------------------------------------------------------------------------

  list(): StoredUser[] {
    return (this.db.prepare("SELECT * FROM users ORDER BY created_at").all() as unknown as UserRow[]).map(toUser);
  }

  count(): number {
    return Number((this.db.prepare("SELECT count(*) AS n FROM users").get() as { n: number }).n);
  }

  findById(id: string): StoredUser | null {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    return row ? toUser(row as unknown as UserRow) : null;
  }

  findByUsername(username: string): StoredUser | null {
    const row = this.db.prepare("SELECT * FROM users WHERE username = ?").get(username);
    return row ? toUser(row as unknown as UserRow) : null;
  }

  create(input: {
    id: string;
    username: string;
    displayName: string;
    passwordHash: string | null;
    role: UserRole;
    dailyTokenQuota: number | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO users (id, username, display_name, password_hash, role, daily_token_quota, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.id, input.username, input.displayName, input.passwordHash, input.role, input.dailyTokenQuota, new Date().toISOString());
  }

  update(
    id: string,
    fields: Partial<{ displayName: string; role: UserRole; disabled: boolean; dailyTokenQuota: number | null; passwordHash: string }>,
  ): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    if (fields.displayName !== undefined) {
      sets.push("display_name = ?");
      values.push(fields.displayName);
    }
    if (fields.role !== undefined) {
      sets.push("role = ?");
      values.push(fields.role);
    }
    if (fields.disabled !== undefined) {
      sets.push("disabled = ?");
      values.push(fields.disabled ? 1 : 0);
    }
    if (fields.dailyTokenQuota !== undefined) {
      sets.push("daily_token_quota = ?");
      values.push(fields.dailyTokenQuota);
    }
    if (fields.passwordHash !== undefined) {
      sets.push("password_hash = ?", "failed_attempts = 0", "locked_until = NULL");
      values.push(fields.passwordHash);
    }
    if (sets.length === 0) return;
    this.db.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
  }

  /** 로그인 실패 기록 (lockUntil이 있으면 잠금) */
  recordLoginFailure(id: string, lockUntil: string | null): void {
    this.db
      .prepare("UPDATE users SET failed_attempts = failed_attempts + 1, locked_until = COALESCE(?, locked_until) WHERE id = ?")
      .run(lockUntil, id);
  }

  recordLoginSuccess(id: string): void {
    this.db
      .prepare("UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
  }

  // ---------------------------------------------------------------------------
  // 세션
  // ---------------------------------------------------------------------------

  createSession(session: StoredSession): void {
    this.db
      .prepare("INSERT INTO sessions (id, user_id, ip, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(session.id, session.userId, session.ip, session.createdAt, session.expiresAt, session.lastSeenAt);
  }

  findSession(id: string): StoredSession | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as unknown as SessionRow | undefined;
    return row
      ? { id: row.id, userId: row.user_id, ip: row.ip, createdAt: row.created_at, expiresAt: row.expires_at, lastSeenAt: row.last_seen_at }
      : null;
  }

  touchSession(id: string, at: string): void {
    this.db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?").run(at, id);
  }

  deleteSession(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  /** 사용자의 모든 세션 삭제 (비밀번호 변경·비활성화 시) */
  deleteUserSessions(userId: string): void {
    this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
  }

  /** 만료 세션 정리 */
  purgeExpiredSessions(now: string): void {
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
  }

  // ---------------------------------------------------------------------------
  // API 키
  // ---------------------------------------------------------------------------

  private readonly apiKeySelect = "SELECT k.*, u.username FROM api_keys k JOIN users u ON u.id = k.user_id";

  createApiKey(input: {
    id: string;
    userId: string;
    name: string;
    keyHash: string;
    prefix: string;
    scopes: ApiKeyScope[];
    expiresAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO api_keys (id, user_id, name, key_hash, prefix, scopes, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.id, input.userId, input.name, input.keyHash, input.prefix, JSON.stringify(input.scopes), input.expiresAt, new Date().toISOString());
  }

  listApiKeys(userId?: string): ApiKeyInfo[] {
    const rows = userId
      ? this.db.prepare(`${this.apiKeySelect} WHERE k.user_id = ? ORDER BY k.created_at DESC`).all(userId)
      : this.db.prepare(`${this.apiKeySelect} ORDER BY k.created_at DESC`).all();
    return (rows as unknown as ApiKeyRow[]).map(toApiKey);
  }

  findApiKeyByHash(keyHash: string): ApiKeyInfo | null {
    const row = this.db.prepare(`${this.apiKeySelect} WHERE k.key_hash = ?`).get(keyHash);
    return row ? toApiKey(row as unknown as ApiKeyRow) : null;
  }

  findApiKey(id: string): ApiKeyInfo | null {
    const row = this.db.prepare(`${this.apiKeySelect} WHERE k.id = ?`).get(id);
    return row ? toApiKey(row as unknown as ApiKeyRow) : null;
  }

  touchApiKey(id: string, ip: string | null): void {
    this.db.prepare("UPDATE api_keys SET last_used_at = ?, last_used_ip = ? WHERE id = ?").run(new Date().toISOString(), ip, id);
  }

  revokeApiKey(id: string): void {
    this.db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(new Date().toISOString(), id);
  }

  /** 키 권한 범위 변경 (관리자 강등 시 일반 사용자 허용 범위로 줄일 때) */
  updateApiKeyScopes(id: string, scopes: ApiKeyScope[]): void {
    this.db.prepare("UPDATE api_keys SET scopes = ? WHERE id = ?").run(JSON.stringify(scopes), id);
  }
}
