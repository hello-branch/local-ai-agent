/**
 * ModelRepository – 모델 등록 정보 저장소
 * =============================================================================
 * Phase 1~2: config/models.jsonc를 관리자가 직접 편집 (FileModelRepository)
 * Phase 3  : SQLite models 테이블 (DbModelRepository)
 *            - 첫 시작 때 models.jsonc의 모델을 한 번 가져온다(seed). 이후에는 DB가 기준이다.
 *            - 모델 관리 화면에서 스캔·추가·수정·삭제·벤치마크 결과를 저장한다.
 *            (models.hash_status / hash_checked_at 열은 예전 해시 검증 기능의 흔적으로 남아 있으며 쓰지 않는다)
 *
 * 정책 검사(중국 모델·라이선스)는 ModelService / ModelAdminService가 맡는다.
 */
import { modelEntrySchema, modelRegistryFileSchema, type ModelEntry } from "@/shared/schemas/model";
import type { ModelBenchmark } from "@/shared/schemas/admin";
import type { AppDatabase } from "../db/database";
import { AppError } from "../errors";
import { getModelsPath } from "../app-paths";
import { CachedJsoncFile, readJsoncFile } from "./jsonc-file";

/** 모델 관리 부가 정보 (벤치마크) */
export interface ModelMeta {
  benchmark: ModelBenchmark | null;
}

export interface ModelRepository {
  /** 등록된 모든 모델 */
  findAll(): ModelEntry[];
  /** ID로 모델 조회. 없으면 null */
  findById(id: string): ModelEntry | null;
  /** [Phase 3] 추가·수정·삭제 (파일 기반 저장소는 지원하지 않음) */
  create(entry: ModelEntry): void;
  update(entry: ModelEntry): void;
  delete(id: string): void;
  getMeta(id: string): ModelMeta;
  setBenchmark(id: string, benchmark: ModelBenchmark): void;
}

const DEFAULT_META: ModelMeta = { benchmark: null };
const readOnly = () => {
  throw new AppError("CONFLICT", "파일 기반 모델 목록은 화면에서 수정할 수 없습니다. config/models.jsonc를 편집하세요.");
};

/** 파일 기반 구현 (Phase 1~2, 설정 검증 테스트) */
export class FileModelRepository implements ModelRepository {
  private readonly file: CachedJsoncFile<typeof modelRegistryFileSchema>;

  constructor(filePath: string = getModelsPath()) {
    this.file = new CachedJsoncFile(filePath, modelRegistryFileSchema);
  }

  findAll(): ModelEntry[] {
    const { models } = this.file.get();
    // 같은 ID가 두 번 등록되면 어느 쪽을 쓸지 모호하므로 오류로 처리한다.
    const seen = new Set<string>();
    for (const model of models) {
      if (seen.has(model.id)) {
        throw new AppError("VALIDATION_ERROR", `models.jsonc에 중복된 모델 ID가 있습니다: ${model.id}`);
      }
      seen.add(model.id);
    }
    return models;
  }

  findById(id: string): ModelEntry | null {
    return this.findAll().find((m) => m.id === id) ?? null;
  }

  create = readOnly;
  update = readOnly;
  delete = readOnly;
  getMeta(): ModelMeta {
    return DEFAULT_META;
  }
  setBenchmark = readOnly;
}

/** 테스트용 메모리 구현 */
export class InMemoryModelRepository implements ModelRepository {
  private readonly meta = new Map<string, ModelMeta>();
  constructor(private readonly models: ModelEntry[]) {}

  findAll(): ModelEntry[] {
    return this.models;
  }
  findById(id: string): ModelEntry | null {
    return this.models.find((m) => m.id === id) ?? null;
  }
  create(entry: ModelEntry): void {
    this.models.push(entry);
  }
  update(entry: ModelEntry): void {
    const index = this.models.findIndex((m) => m.id === entry.id);
    if (index >= 0) this.models[index] = entry;
  }
  delete(id: string): void {
    const index = this.models.findIndex((m) => m.id === id);
    if (index >= 0) this.models.splice(index, 1);
  }
  getMeta(id: string): ModelMeta {
    return this.meta.get(id) ?? DEFAULT_META;
  }
  setBenchmark(id: string, benchmark: ModelBenchmark): void {
    this.meta.set(id, { ...this.getMeta(id), benchmark });
  }
}

interface ModelRow {
  id: string;
  data: string;
  benchmark: string | null;
}

/** [Phase 3] SQLite 구현 */
export class DbModelRepository implements ModelRepository {
  constructor(
    private readonly database: AppDatabase,
    seedFile: string = getModelsPath(),
  ) {
    this.seed(seedFile);
  }

  private get db() {
    return this.database.db;
  }

  /** 테이블이 비어 있고 아직 가져온 적이 없으면 models.jsonc에서 가져온다. */
  private seed(seedFile: string): void {
    const seeded = this.db.prepare("SELECT 1 FROM settings WHERE key = 'models_seeded'").get();
    if (seeded) return;
    let models: ModelEntry[] = [];
    try {
      models = readJsoncFile(seedFile, modelRegistryFileSchema).models;
    } catch {
      models = []; // 시드 파일이 없거나 잘못되어도 빈 목록으로 시작 (화면에서 등록 가능)
    }
    this.database.transaction(() => {
      for (const model of models) {
        if (!this.findById(model.id)) this.create(model);
      }
      this.db
        .prepare("INSERT INTO settings (key, value, updated_at) VALUES ('models_seeded', ?, ?)")
        .run(JSON.stringify({ from: seedFile, count: models.length }), new Date().toISOString());
    });
  }

  private parse(row: ModelRow): ModelEntry {
    // 저장 이후 스키마에 필드가 추가되어도 기본값이 채워지도록 다시 검증한다.
    return modelEntrySchema.parse(JSON.parse(row.data));
  }

  findAll(): ModelEntry[] {
    return (this.db.prepare("SELECT * FROM models ORDER BY created_at, id").all() as unknown as ModelRow[]).map((r) => this.parse(r));
  }

  findById(id: string): ModelEntry | null {
    const row = this.db.prepare("SELECT * FROM models WHERE id = ?").get(id) as unknown as ModelRow | undefined;
    return row ? this.parse(row) : null;
  }

  create(entry: ModelEntry): void {
    const now = new Date().toISOString();
    this.db.prepare("INSERT INTO models (id, data, created_at, updated_at) VALUES (?, ?, ?, ?)").run(entry.id, JSON.stringify(entry), now, now);
  }

  update(entry: ModelEntry): void {
    this.db.prepare("UPDATE models SET data = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(entry), new Date().toISOString(), entry.id);
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM models WHERE id = ?").run(id);
  }

  getMeta(id: string): ModelMeta {
    const row = this.db.prepare("SELECT benchmark FROM models WHERE id = ?").get(id) as unknown as
      | Pick<ModelRow, "benchmark">
      | undefined;
    if (!row) return DEFAULT_META;
    return {
      benchmark: row.benchmark ? (JSON.parse(row.benchmark) as ModelBenchmark) : null,
    };
  }

  setBenchmark(id: string, benchmark: ModelBenchmark): void {
    this.db.prepare("UPDATE models SET benchmark = ? WHERE id = ?").run(JSON.stringify(benchmark), id);
  }
}
