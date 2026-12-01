/**
 * ModelAdminService – 모델 관리: 스캔·등록·수정·삭제 (설계서 §10.3~10.4) – [Phase 3]
 * =============================================================================
 * 추가 절차
 *   1) GGUF 파일을 data/models/에 반입 → [폴더 스캔]
 *   2) 스캔이 GGUF 헤더를 읽어 레이어 수·컨텍스트·양자화·KV 크기를 자동으로 채우고,
 *      헤더의 이름·베이스 모델·토크나이저로 금지 키워드를 미리 검사한다.
 *      data/model-catalog.json(반입 승인 목록)에 같은 파일이 있으면 개발사·라이선스도 미리 채운다.
 *   3) 관리자가 개발사·국가·베이스 모델·라이선스를 확인해 [등록]
 *      → 출처·라이선스 정책 검사(입력값 + GGUF 헤더) 통과 시에만 저장 (설계서 §4.1)
 *   ※ 등록 시 SHA-256 해시 검증은 하지 않는다. 반입 파일 확인은 반입 절차(보안 검토)에서 한다.
 *
 * 삭제 절차
 *   - 로드 중인 모델, 빠른/품질/임베딩 모드로 지정된 모델은 삭제할 수 없다(먼저 지정 변경).
 *   - 파일은 지우지 않고 data/models/trash/로 옮긴다(실수 복구용).
 *
 * 모든 변경은 감사 로그(kind=admin)에 남는다.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { RegisterModelInput, ScannedModelFile, UpdateModelInput } from "@/shared/schemas/admin";
import type { AuthUser } from "@/shared/schemas/auth";
import { modelEntrySchema, type ModelEntry, type ModelInfo } from "@/shared/schemas/model";
import { AppError, errorMessage } from "../errors";
import { formatZodIssues } from "../http/api-response";
import { readGgufMetadata, summarizeGguf, type GgufSummary } from "../models/gguf-reader";
import { ModelPolicyChecker } from "../policy/model-policy-checker";
import type { AuditRepository } from "../repositories/audit-repository";
import type { DocumentRepository } from "../repositories/document-repository";
import type { ConfigService } from "./config-service";
import type { ModelService } from "./model-service";

/** 런타임 상태 조회 (삭제 가능 여부 판단) */
export interface LoadedModelProbe {
  getActiveModel(): ModelInfo | null;
}

export class ModelAdminService {
  constructor(
    private readonly configService: ConfigService,
    private readonly modelService: ModelService,
    private readonly runtime: LoadedModelProbe,
    private readonly documents: DocumentRepository,
    private readonly audit: AuditRepository,
  ) {}

  private get store() {
    return this.modelService.store;
  }

  private checker(): ModelPolicyChecker {
    return new ModelPolicyChecker(this.configService.get().modelPolicy);
  }

  /** 반입 승인 목록 (data/model-catalog.json, 없으면 빈 목록) */
  private async loadCatalog(): Promise<Partial<RegisterModelInput>[]> {
    const file = path.join(path.dirname(this.configService.getPaths().modelsDir), "model-catalog.json");
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
      return Array.isArray(parsed) ? (parsed as Partial<RegisterModelInput>[]) : [];
    } catch {
      return [];
    }
  }

  /** GGUF 헤더 요약 (실패하면 오류 메시지) */
  private async readSummary(filePath: string): Promise<GgufSummary> {
    return summarizeGguf(await readGgufMetadata(filePath));
  }

  // ---------------------------------------------------------------------------
  // 스캔
  // ---------------------------------------------------------------------------

  /** 모델 폴더(하위 폴더 포함)에서 등록되지 않은 .gguf 파일 찾기 */
  async scan(): Promise<ScannedModelFile[]> {
    const modelsDir = this.configService.getPaths().modelsDir;
    const registered = new Set(this.store.findAll().map((m) => path.normalize(m.file).toLowerCase()));
    const catalog = await this.loadCatalog();
    const results: ScannedModelFile[] = [];

    const walk = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "trash") await walk(full);
          continue;
        }
        if (!entry.name.toLowerCase().endsWith(".gguf")) continue;
        const relative = path.relative(modelsDir, full);
        if (registered.has(path.normalize(relative).toLowerCase())) continue;
        // 이미지 입력용 프로젝터(mmproj)는 단독 모델이 아니므로 목록에서 뺀다.
        if (/mmproj/i.test(entry.name)) continue;

        const { size } = await fs.stat(full);
        let metadata: GgufSummary | null = null;
        let error: string | null = null;
        try {
          metadata = await this.readSummary(full);
        } catch (e) {
          error = errorMessage(e);
        }
        results.push({
          file: relative.split(path.sep).join("/"),
          sizeBytes: size,
          metadata,
          policyViolations: metadata ? this.checker().checkTexts(headerTexts(metadata)) : [],
          catalog: catalog.find((c) => c.file && path.normalize(c.file).toLowerCase() === path.normalize(relative).toLowerCase()) ?? null,
          error,
        });
      }
    };
    await walk(modelsDir);
    return results;
  }

  // ---------------------------------------------------------------------------
  // 등록·수정·삭제
  // ---------------------------------------------------------------------------

  async register(actor: AuthUser, input: RegisterModelInput): Promise<ModelInfo> {
    if (this.store.findById(input.id)) throw new AppError("CONFLICT", `이미 있는 모델 ID입니다: ${input.id}`);
    const filePath = this.modelService.resolveModelFile(input);
    try {
      await fs.access(filePath);
    } catch {
      throw new AppError("NOT_FOUND", `모델 파일이 없습니다: ${filePath}`);
    }

    // GGUF 헤더로 빠진 값을 채운다.
    let summary: GgufSummary | null = null;
    try {
      summary = await this.readSummary(filePath);
    } catch (error) {
      throw new AppError("VALIDATION_ERROR", `GGUF 헤더를 읽을 수 없습니다: ${errorMessage(error)}`);
    }
    const parsed = modelEntrySchema.safeParse({
      ...input,
      quantization: input.quantization ?? summary.quantization ?? "unknown",
      paramsB: input.paramsB ?? summary.paramsB ?? undefined,
      layerCount: input.layerCount ?? summary.layerCount ?? undefined,
      maxContext: input.maxContext ?? summary.maxContext ?? undefined,
      kvCacheBytesPerTokenF16: input.kvCacheBytesPerTokenF16 ?? summary.kvCacheBytesPerTokenF16 ?? undefined,
    });
    if (!parsed.success) {
      throw new AppError("VALIDATION_ERROR", "GGUF 헤더에 없는 값(파라미터 수·레이어 수·컨텍스트)을 직접 입력하세요.", formatZodIssues(parsed.error));
    }
    const entry = parsed.data;

    // 정책 검사: 입력값 + GGUF 헤더의 이름·베이스 모델·토크나이저 (설계서 §4.1 "하나라도 실패하면 등록 차단")
    const violations = [...this.checker().check(entry).violations, ...this.checker().checkTexts(headerTexts(summary))];
    if (violations.length > 0) {
      this.audit.add({ userId: actor.id, kind: "admin", action: "model.register", target: entry.id, ok: false, detail: { violations } });
      throw new AppError("POLICY_VIOLATION", `모델 정책 위반으로 등록할 수 없습니다: ${[...new Set(violations)].join(" / ")}`, violations);
    }

    this.store.create(entry);
    this.audit.add({ userId: actor.id, kind: "admin", action: "model.register", target: entry.id, ok: true, detail: { file: entry.file } });
    return this.modelService.get(entry.id);
  }

  update(actor: AuthUser, id: string, input: UpdateModelInput): ModelInfo {
    const current = this.store.findById(id);
    if (!current) throw new AppError("NOT_FOUND", `등록되지 않은 모델입니다: ${id}`);
    const next: ModelEntry = modelEntrySchema.parse({ ...current, ...input });
    const policy = this.checker().check(next);
    if (!policy.passed) throw new AppError("POLICY_VIOLATION", `모델 정책 위반: ${policy.violations.join(" / ")}`, policy.violations);
    this.store.update(next);
    this.audit.add({ userId: actor.id, kind: "admin", action: "model.update", target: id, ok: true, detail: input });
    return this.modelService.get(id);
  }

  async delete(actor: AuthUser, id: string, options: { moveFileToTrash: boolean }): Promise<void> {
    const model = this.store.findById(id);
    if (!model) throw new AppError("NOT_FOUND", `등록되지 않은 모델입니다: ${id}`);
    const config = this.configService.get();
    if (this.runtime.getActiveModel()?.id === id && config.runtime.manageProcess) {
      throw new AppError("CONFLICT", "로드 중인 모델입니다. [모델 종료] 후 삭제하세요.");
    }
    const roles = [
      config.llm.fastModelId === id ? "빠른 모드" : null,
      config.llm.qualityModelId === id ? "품질 모드" : null,
      config.embedding.modelId === id ? "임베딩" : null,
    ].filter(Boolean);
    if (roles.length > 0) {
      throw new AppError("CONFLICT", `${roles.join("·")} 모델로 지정되어 있습니다. 설정에서 다른 모델로 바꾼 뒤 삭제하세요.`);
    }
    const usedBy = this.documents.listCollections().filter((c) => c.embeddingModelId === id);
    if (usedBy.length > 0) {
      throw new AppError("CONFLICT", `이 임베딩 모델로 색인된 컬렉션이 있습니다: ${usedBy.map((c) => c.name).join(", ")}. 다른 모델로 재색인한 뒤 삭제하세요.`);
    }

    this.store.delete(id);
    let movedTo: string | null = null;
    if (options.moveFileToTrash) {
      const source = this.modelService.resolveModelFile(model);
      const trash = path.join(this.configService.getPaths().modelsDir, "trash");
      await fs.mkdir(trash, { recursive: true });
      movedTo = path.join(trash, path.basename(source));
      await fs.rename(source, movedTo).catch((error: unknown) => {
        movedTo = null;
        console.error("[models] 휴지통 이동 실패:", error);
      });
    }
    this.audit.add({ userId: actor.id, kind: "admin", action: "model.delete", target: id, ok: true, detail: { movedTo } });
  }
}

/** 정책 검사용 GGUF 헤더 문자열 */
function headerTexts(summary: GgufSummary): string[] {
  return [summary.name, summary.tokenizer, summary.architecture, ...summary.baseModels].filter((t): t is string => Boolean(t));
}
