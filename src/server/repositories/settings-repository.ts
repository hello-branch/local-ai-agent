/**
 * SettingsRepository – DB에 저장하는 설정 (SQLite) – [Phase 3]
 * =============================================================================
 *   settings      : 키-값(JSON). 관리자 정책(admin_policy), 하드웨어 기록(hardware_snapshot) 등
 *   user_settings : 사용자 개인 기본 실행 제한
 *
 * 값 형식 검증은 서비스(ConfigService 등)에서 Zod로 한다. 여기서는 JSON 저장·조회만 한다.
 */
import type { AppDatabase } from "../db/database";

export class SettingsRepository {
  /** 값이 바뀔 때마다 증가 (ConfigService가 캐시 무효화에 사용) */
  private version = 0;

  constructor(private readonly database: AppDatabase) {}

  get changeVersion(): number {
    return this.version;
  }

  /** 설정 값 조회 (없으면 null) */
  get(key: string): unknown {
    const row = this.database.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as unknown) : null;
  }

  set(key: string, value: unknown, updatedBy: string | null = null): void {
    this.database.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(key, JSON.stringify(value), new Date().toISOString(), updatedBy);
    this.version += 1;
  }

  delete(key: string): void {
    this.database.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
    this.version += 1;
  }

  getUserSettings(userId: string): unknown {
    const row = this.database.db.prepare("SELECT value FROM user_settings WHERE user_id = ?").get(userId) as
      | { value: string }
      | undefined;
    return row ? (JSON.parse(row.value) as unknown) : null;
  }

  setUserSettings(userId: string, value: unknown): void {
    this.database.db
      .prepare(
        `INSERT INTO user_settings (user_id, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(userId, JSON.stringify(value), new Date().toISOString());
  }
}
