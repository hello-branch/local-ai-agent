/**
 * ModelService – 모델 목록·정책 검사·선택
 * =============================================================================
 * - 등록된 모델에 정책 검사 결과와 파일 존재 여부를 붙여 돌려준다.
 * - 모드(fast/quality)에 맞는 모델을 고르고, 로드 가능한지(정책 통과·파일 존재·활성화) 확인한다.
 *
 * Phase 3에서 추가된 기능: 모델 스캔/추가/삭제, 벤치마크 (설계서 §10)
 */
import fs from "node:fs";
import path from "node:path";
import type { LlmMode } from "@/shared/schemas/config";
import type { ModelEntry, ModelInfo } from "@/shared/schemas/model";
import { AppError } from "../errors";
import { ModelPolicyChecker } from "../policy/model-policy-checker";
import type { ModelRepository } from "../repositories/model-repository";
import type { ConfigService } from "./config-service";

export class ModelService {
  constructor(
    private readonly repository: ModelRepository,
    private readonly configService: ConfigService,
  ) {}

  /** 모델 파일의 절대 경로 (models.jsonc의 file은 paths.modelsDir 기준) */
  resolveModelFile(model: Pick<ModelEntry, "file">): string {
    return path.isAbsolute(model.file)
      ? model.file
      : path.join(this.configService.getPaths().modelsDir, model.file);
  }

  /**
   * [Phase 4] 모델의 mmproj(이미지 프로젝터) 절대 경로. 지정이 없거나 파일이 없으면 null
   */
  resolveMmprojFile(model: Pick<ModelEntry, "mmprojFile">): string | null {
    if (!model.mmprojFile) return null;
    const file = path.isAbsolute(model.mmprojFile)
      ? model.mmprojFile
      : path.join(this.configService.getPaths().modelsDir, model.mmprojFile);
    return fs.existsSync(file) ? file : null;
  }

  /** 등록 정보 + 정책 검사 + 파일 상태 */
  private toInfo(model: ModelEntry, checker: ModelPolicyChecker): ModelInfo {
    const policy = checker.check(model);
    const stat = fs.statSync(this.resolveModelFile(model), { throwIfNoEntry: false });
    return {
      ...model,
      policyPassed: policy.passed,
      policyViolations: policy.violations,
      fileExists: Boolean(stat?.isFile()),
      fileSizeBytes: stat?.isFile() ? stat.size : null,
      // [Phase 3] 벤치마크 결과
      ...this.repository.getMeta(model.id),
    };
  }

  /** 전체 모델 목록 (정책 검사 결과 포함) */
  list(): ModelInfo[] {
    const checker = new ModelPolicyChecker(this.configService.get().modelPolicy);
    return this.repository.findAll().map((model) => this.toInfo(model, checker));
  }

  /** ID로 모델 조회 (정책 검사 결과 포함). 없으면 NOT_FOUND */
  get(id: string): ModelInfo {
    const model = this.repository.findById(id);
    if (!model) {
      throw new AppError("NOT_FOUND", `등록되지 않은 모델입니다: ${id} (config/models.jsonc 확인)`);
    }
    return this.toInfo(model, new ModelPolicyChecker(this.configService.get().modelPolicy));
  }

  /** [Phase 3] 저장소 (모델 관리 서비스가 사용) */
  get store(): ModelRepository {
    return this.repository;
  }

  /** 모드에 지정된 모델 ID */
  modelIdForMode(mode: LlmMode): string {
    const { llm } = this.configService.get();
    return mode === "fast" ? llm.fastModelId : llm.qualityModelId;
  }

  /**
   * 로드 가능한 모델인지 확인하고 정보를 돌려준다.
   * 정책 위반·비활성화·파일 없음이면 이유를 담아 오류를 던진다.
   */
  getLoadable(id: string, kind: ModelInfo["kind"] = "chat"): ModelInfo {
    const info = this.get(id);
    if (!info.policyPassed) {
      throw new AppError(
        "POLICY_VIOLATION",
        `모델 정책 위반으로 사용할 수 없습니다: ${info.displayName} → ${info.policyViolations.join(" / ")}`,
        info.policyViolations,
      );
    }
    if (!info.enabled) {
      throw new AppError("CONFLICT", `비활성화된 모델입니다: ${info.displayName}`);
    }
    if (info.kind !== kind) {
      throw new AppError("VALIDATION_ERROR", `${kind} 모델이 아닙니다: ${info.displayName} (kind=${info.kind})`);
    }
    if (!info.fileExists) {
      throw new AppError(
        "NOT_FOUND",
        `모델 파일이 없습니다: ${this.resolveModelFile(info)} (GGUF 파일을 반입했는지 확인하세요)`,
      );
    }
    return info;
  }
}
