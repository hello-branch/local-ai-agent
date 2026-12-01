/**
 * AppDatabase – SQLite 연결·마이그레이션·트랜잭션 (설계서 §2.1 DB)
 * =============================================================================
 * Node.js 내장 SQLite(node:sqlite, Node 22.13+)를 사용한다.
 *   - 별도 네이티브 모듈(better-sqlite3 등) 빌드·반입이 필요 없어 폐쇄망 배포가 단순하다.
 *   - FTS5 전문 검색(unicode61, trigram 토크나이저)이 기본 포함되어 있다.
 *
 * [설계 변경] 벡터 검색은 sqlite-vec 확장 대신 "임베딩을 BLOB으로 저장하고 메모리에서
 * 코사인 유사도 계산"으로 구현했다(SearchService). 단일 PC 규모(수만 청크)에서는 충분히 빠르고,
 * 확장(.dll) 반입·로드가 필요 없다.
 *
 * 마이그레이션: PRAGMA user_version에 적용한 버전을 기록하고, 아직 적용하지 않은 SQL만 차례로 실행한다.
 * 트랜잭션: transaction(fn) 안의 작업은 모두 성공하거나 모두 취소된다(문서 색인 교체 등).
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * 버전별 스키마 변경. 배열 순서 = 버전 (index 0 → user_version 1)
 * 대부분 SQL 문자열이고, 조건부 변경이 필요하면 함수로 둔다(같은 트랜잭션 안에서 실행).
 */
type Migration = string | ((db: DatabaseSync) => void);

const MIGRATIONS: Migration[] = [
  // v1: 문서 컬렉션·문서·페이지·청크 + 전문 검색 색인
  `
  CREATE TABLE collections (
    id                 TEXT PRIMARY KEY,
    name               TEXT NOT NULL UNIQUE,
    description        TEXT NOT NULL DEFAULT '',
    embedding_model_id TEXT,            -- 색인에 쓴 임베딩 모델 (바뀌면 재색인 필요)
    embedding_dims     INTEGER,
    created_at         TEXT NOT NULL
  );

  CREATE TABLE documents (
    id            TEXT PRIMARY KEY,
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    file_name     TEXT NOT NULL,
    extension     TEXT NOT NULL,
    size_bytes    INTEGER NOT NULL,
    sha256        TEXT NOT NULL,
    stored_path   TEXT NOT NULL,        -- 원본 보관 경로 (paths.documentsDir 기준)
    status        TEXT NOT NULL,        -- pending / processing / ready / error
    progress      TEXT,
    error_message TEXT,
    page_count    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    UNIQUE (collection_id, sha256)      -- 같은 컬렉션에 같은 파일 중복 업로드 방지
  );

  CREATE TABLE pages (
    document_id    TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    page_no        INTEGER NOT NULL,
    text           TEXT NOT NULL,
    source         TEXT NOT NULL,       -- text / ocr / manual / empty
    ocr_confidence REAL,
    needs_review   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (document_id, page_no)
  );

  CREATE TABLE chunks (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id    TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    collection_id  TEXT NOT NULL,
    chunk_index    INTEGER NOT NULL,    -- 문서 안 순서 (주변 문맥 조회용)
    page_from      INTEGER NOT NULL,
    page_to        INTEGER NOT NULL,
    heading        TEXT NOT NULL DEFAULT '',
    text           TEXT NOT NULL,
    ocr            INTEGER NOT NULL DEFAULT 0,
    ocr_confidence REAL,
    embedding      BLOB                 -- Float32 정규화 벡터 (임베딩 비활성 시 NULL)
  );
  CREATE INDEX idx_chunks_document ON chunks(document_id, chunk_index);
  CREATE INDEX idx_chunks_collection ON chunks(collection_id);

  -- 단어 단위 색인: 공백 기준 어절 + 접두어 검색("연차"* → 연차는, 연차를 …)으로 한국어 조사 처리
  CREATE VIRTUAL TABLE chunks_fts_word USING fts5(
    text, heading, content='chunks', content_rowid='id', tokenize='unicode61 remove_diacritics 0'
  );
  -- 3글자 단위 색인: 띄어쓰기 없는 복합어 중간 일치("휴가이월" 안의 "가이월") 보완
  CREATE VIRTUAL TABLE chunks_fts_tri USING fts5(
    text, content='chunks', content_rowid='id', tokenize='trigram'
  );

  -- chunks 변경 시 두 색인을 자동으로 맞춘다. (외부 콘텐츠 FTS 표준 패턴)
  CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts_word(rowid, text, heading) VALUES (new.id, new.text, new.heading);
    INSERT INTO chunks_fts_tri(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts_word(chunks_fts_word, rowid, text, heading) VALUES ('delete', old.id, old.text, old.heading);
    INSERT INTO chunks_fts_tri(chunks_fts_tri, rowid, text) VALUES ('delete', old.id, old.text);
  END;
  `,

  // v2 [Phase 3]: 사용자·세션·API 키, 컬렉션 소유·공유, 모델 등록, 설정, 실행·감사·사용량 기록
  `
  CREATE TABLE users (
    id                TEXT PRIMARY KEY,
    username          TEXT NOT NULL UNIQUE,
    display_name      TEXT NOT NULL,
    password_hash     TEXT,              -- scrypt 해시 (NULL = 비밀번호 미설정)
    role              TEXT NOT NULL,     -- admin / user
    disabled          INTEGER NOT NULL DEFAULT 0,
    failed_attempts   INTEGER NOT NULL DEFAULT 0,
    locked_until      TEXT,
    daily_token_quota INTEGER,           -- NULL = 설정 기본값
    created_at        TEXT NOT NULL,
    last_login_at     TEXT
  );

  CREATE TABLE sessions (
    id           TEXT PRIMARY KEY,       -- 세션 토큰의 SHA-256 (원문은 쿠키에만)
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ip           TEXT,                   -- 발급 IP (다른 IP에서 쓰면 무효)
    created_at   TEXT NOT NULL,
    expires_at   TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );
  CREATE INDEX idx_sessions_user ON sessions(user_id);

  CREATE TABLE api_keys (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    key_hash     TEXT NOT NULL UNIQUE,   -- 원문 키의 SHA-256
    prefix       TEXT NOT NULL,
    scopes       TEXT NOT NULL,          -- JSON 배열
    expires_at   TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    last_used_at TEXT,
    last_used_ip TEXT,
    revoked_at   TEXT
  );

  -- 컬렉션 소유자 (NULL = 공유 컬렉션). 공유 컬렉션은 shared_with_all=1이면 모두, 0이면 권한 부여된 사용자만
  ALTER TABLE collections ADD COLUMN owner_id TEXT REFERENCES users(id) ON DELETE SET NULL;
  ALTER TABLE collections ADD COLUMN shared_with_all INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE collection_grants (
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (collection_id, user_id)
  );
  -- 컬렉션 이름은 v1의 UNIQUE 제약대로 전체에서 고유 (사용자 간 혼동 방지)

  CREATE TABLE models (
    id              TEXT PRIMARY KEY,
    data            TEXT NOT NULL,       -- ModelEntry JSON
    hash_status     TEXT NOT NULL DEFAULT 'unverified',
    hash_checked_at TEXT,
    benchmark       TEXT,                -- ModelBenchmark JSON
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );

  CREATE TABLE settings (
    key        TEXT PRIMARY KEY,         -- admin_policy, hardware_snapshot, hardware_notice, models_seeded
    value      TEXT NOT NULL,            -- JSON
    updated_at TEXT NOT NULL,
    updated_by TEXT
  );

  CREATE TABLE user_settings (
    user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    value      TEXT NOT NULL,            -- 개인 기본 실행 제한 JSON
    updated_at TEXT NOT NULL
  );

  CREATE TABLE runs (
    id                TEXT PRIMARY KEY,
    user_id           TEXT,
    channel           TEXT NOT NULL,
    mode              TEXT NOT NULL,
    model_id          TEXT NOT NULL,
    started_at        TEXT NOT NULL,
    finished_at       TEXT NOT NULL,
    stop_reason       TEXT NOT NULL,
    summarized        INTEGER NOT NULL,
    iterations        INTEGER NOT NULL,
    tool_calls        INTEGER NOT NULL,
    prompt_tokens     INTEGER NOT NULL,
    completion_tokens INTEGER NOT NULL,
    total_tokens      INTEGER NOT NULL,
    elapsed_ms        INTEGER NOT NULL,
    queue_wait_ms     INTEGER NOT NULL,
    tokens_per_sec    REAL,
    error_message     TEXT,
    question_preview  TEXT NOT NULL,
    limits            TEXT NOT NULL      -- 적용된 상한 JSON
  );
  CREATE INDEX idx_runs_started ON runs(started_at);
  CREATE INDEX idx_runs_user ON runs(user_id, started_at);

  CREATE TABLE audit_logs (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    at      TEXT NOT NULL,
    user_id TEXT,
    kind    TEXT NOT NULL,               -- tool / approval / admin / auth
    action  TEXT NOT NULL,
    target  TEXT,
    ok      INTEGER NOT NULL,
    detail  TEXT,                        -- JSON (쉘 명령·diff 등 전체 보존)
    run_id  TEXT,
    ip      TEXT
  );
  CREATE INDEX idx_audit_at ON audit_logs(at);
  CREATE INDEX idx_audit_user ON audit_logs(user_id, id);

  CREATE TABLE gateway_usage (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    at                TEXT NOT NULL,
    user_id           TEXT,
    api_key_id        TEXT,
    ip                TEXT,
    endpoint          TEXT NOT NULL,
    requested_model   TEXT,
    actual_model      TEXT,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    duration_ms       INTEGER NOT NULL,
    status            INTEGER NOT NULL
  );
  CREATE INDEX idx_usage_user ON gateway_usage(user_id, at);
  `,

  // ---------------------------------------------------------------------------
  // v3 [Phase 4] OCR VLM 보정, 품질 평가 결과
  // ---------------------------------------------------------------------------
  `
  -- VLM 보정 결과 (설계서 §7.4). vlm_status: NULL(대상 아님·미처리) / done / accepted / failed
  ALTER TABLE pages ADD COLUMN vlm_text TEXT;
  ALTER TABLE pages ADD COLUMN vlm_status TEXT;
  ALTER TABLE pages ADD COLUMN vlm_similarity REAL;
  ALTER TABLE pages ADD COLUMN vlm_checked_at TEXT;
  -- 페이지를 바로 세운 각도(도). 기울기 보정을 하지 않았으면 NULL
  ALTER TABLE pages ADD COLUMN skew_deg REAL;

  -- 품질 평가 실행 (설계서 §12)
  CREATE TABLE eval_runs (
    id          TEXT PRIMARY KEY,
    started_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
    model_id    TEXT,
    sets        TEXT NOT NULL,            -- JSON 배열 (tool / rag / data)
    status      TEXT NOT NULL,            -- running / completed / cancelled / error
    total       INTEGER NOT NULL DEFAULT 0,
    done        INTEGER NOT NULL DEFAULT 0,
    started_at  TEXT NOT NULL,
    finished_at TEXT,
    summary     TEXT,                     -- JSON (세트별 점수)
    error       TEXT
  );
  CREATE INDEX idx_eval_runs_started ON eval_runs(started_at);

  -- 문항별 결과
  CREATE TABLE eval_results (
    run_id      TEXT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
    set_name    TEXT NOT NULL,
    case_id     TEXT NOT NULL,
    passed      INTEGER NOT NULL,
    scores      TEXT NOT NULL,            -- JSON (항목별 통과 여부)
    question    TEXT NOT NULL,
    answer      TEXT NOT NULL,
    tools       TEXT NOT NULL,            -- JSON (호출한 Tool 이름·성공 여부)
    stop_reason TEXT,
    duration_ms INTEGER NOT NULL,
    tokens      INTEGER NOT NULL DEFAULT 0,
    error       TEXT,
    PRIMARY KEY (run_id, set_name, case_id)
  );
  `,

  // ---------------------------------------------------------------------------
  // v4 청크별 임베딩 모델 기록
  //   컬렉션에 모델 하나만 기록하면, 모델을 바꾼 뒤 문서 1건만 다시 색인해도 기록이 바뀌어
  //   옛 모델 벡터와 새 모델 벡터가 (차원이 같으면) 검색에서 조용히 섞인다.
  //   청크마다 모델을 남겨 검색은 "현재 모델로 만든 벡터만" 쓰고, 재색인 필요 여부를 정확히 판단한다.
  //   ALTER TABLE ADD COLUMN에는 IF NOT EXISTS가 없어, 열이 이미 있으면(버전 기록만 낮아진 DB) 건너뛴다.
  // ---------------------------------------------------------------------------
  (db) => {
    const columns = db.prepare("PRAGMA table_info(chunks)").all() as unknown as { name: string }[];
    if (!columns.some((c) => c.name === "embedding_model")) db.exec("ALTER TABLE chunks ADD COLUMN embedding_model TEXT");
    db.exec(`
      -- 기존 벡터는 컬렉션에 기록된 모델로 만든 것으로 본다(이전 버전은 컬렉션 단위로만 기록했음).
      UPDATE chunks
         SET embedding_model = (SELECT col.embedding_model_id FROM collections col WHERE col.id = chunks.collection_id)
       WHERE embedding IS NOT NULL AND embedding_model IS NULL;
      CREATE INDEX IF NOT EXISTS idx_chunks_collection_model ON chunks(collection_id, embedding_model);
    `);
  },
];

export class AppDatabase {
  readonly db: DatabaseSync;
  /** 중첩 transaction() 호출 깊이 (안쪽 호출은 바깥 트랜잭션에 합류) */
  private depth = 0;

  /** @param file DB 파일 경로. ":memory:"면 메모리 DB(테스트용) */
  constructor(private readonly file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // WAL: 읽기와 쓰기가 서로 막지 않음 / 외래 키 제약 활성화 / 잠금 시 5초까지 재시도
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  /** 아직 적용하지 않은 마이그레이션을 순서대로 적용 */
  private migrate(): void {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
    const current = row?.user_version ?? 0;
    // [Phase 4] 업데이트 후 첫 실행: 스키마를 바꾸기 전에 DB를 백업한다(설계서 §15-7).
    if (current > 0 && current < MIGRATIONS.length) this.backupBeforeMigration(current);
    for (let version = current; version < MIGRATIONS.length; version += 1) {
      this.transaction(() => {
        const migration = MIGRATIONS[version]!;
        if (typeof migration === "string") this.db.exec(migration);
        else migration(this.db);
        // PRAGMA는 바인딩 파라미터를 쓸 수 없어 정수를 직접 넣는다(코드 상수라 안전).
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
      });
    }
  }

  /**
   * [Phase 4] 마이그레이션 전 백업: 같은 폴더의 backups/app-v<현재 버전>-<시각>.db
   * VACUUM INTO는 WAL 모드에서도 일관된 사본을 만든다. 메모리 DB는 건너뛴다.
   */
  private backupBeforeMigration(currentVersion: number): void {
    if (!this.file || this.file === ":memory:") return;
    try {
      const dir = path.join(path.dirname(this.file), "backups");
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const target = path.join(dir, `${path.basename(this.file, ".db")}-v${currentVersion}-${stamp}.db`);
      // 경로는 SQL 문자열 리터럴로만 넣을 수 있어 작은따옴표를 이스케이프한다.
      this.db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
      console.log(`[db] 스키마 v${currentVersion} → v${MIGRATIONS.length} 업데이트 전 백업: ${target}`);
    } catch (error) {
      // 백업 실패로 앱이 멈추지 않게 하되, 반드시 로그를 남긴다.
      console.error("[db] 마이그레이션 전 백업 실패:", error);
    }
  }

  /** 현재 스키마 버전 (업데이트 도구·관리 화면 표시용) */
  get schemaVersion(): number {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
    return row?.user_version ?? 0;
  }

  /** 앱이 기대하는 최신 스키마 버전 */
  static get latestSchemaVersion(): number {
    return MIGRATIONS.length;
  }

  /**
   * 트랜잭션 실행. fn이 예외를 던지면 모든 변경을 되돌린다(ROLLBACK).
   * node:sqlite는 동기 API이므로 fn도 동기 함수여야 한다(중간에 await 금지).
   */
  transaction<T>(fn: () => T): T {
    if (this.depth > 0) {
      // 이미 트랜잭션 안이면 그대로 합류 (바깥에서 한 번에 커밋·롤백)
      this.depth += 1;
      try {
        return fn();
      } finally {
        this.depth -= 1;
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.depth = 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.depth = 0;
    }
  }

  close(): void {
    this.db.close();
  }
}
