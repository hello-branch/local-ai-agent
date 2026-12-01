/**
 * ConfigService – 환경설정 서비스
 * =============================================================================
 * 설정 계층 (설계서 §9.1, 아래가 위를 덮어씀)
 *   1) 코드 기본값                  (src/shared/schemas/config.ts의 .default)
 *   2) config/agent.config.jsonc   (관리자 배포값)
 *   3) [Phase 3] 관리자 정책         (DB settings.admin_policy – 관리 화면에서 변경)
 *   4) [Phase 3] 사용자 개인 설정    (DB user_settings – 3)의 상한 이하만)
 *   5) 요청별 덮어쓰기               (채팅 화면 실행 제한 폼 – 3)의 상한 이하만)
 *   ※ 관리자가 잠근 항목(locked)은 4)·5)를 무시하고 항상 3)의 값을 쓴다.
 *
 * get()은 1)~3)을 합친 "유효 설정"을 돌려준다. 파일이 바뀌거나 정책이 바뀌면 다시 계산하고,
 * 그 밖에는 캐시를 쓴다(get()은 요청마다 여러 번 호출되므로).
 */
import path from "node:path";
import { agentConfigSchema, type AgentConfig, type RunLimitsOverride } from "@/shared/schemas/config";
import type { LimitKey } from "@/shared/schemas/admin";
import type { EffectiveLimits } from "@/shared/types/agent-events";
import { resolveFromRoot } from "../app-paths";
import type { ConfigRepository } from "../repositories/config-repository";

/** 절대 경로로 바꾼 주요 경로 모음 */
export interface ResolvedPaths {
  modelsDir: string;
  workspaceDir: string;
  logsDir: string;
  cpuBinDir: string;
  cudaBinDir: string;
  duckdbExtensionDir: string;
  /** [Phase 2] 업로드 문서 원본 */
  documentsDir: string;
  /**
   * 업로드 임시 파일 폴더 (문서 폴더의 상위 데이터 폴더 아래 tmp/uploads)
   * OS 임시 폴더 대신 문서 폴더와 같은 볼륨에 두어, 보관 폴더로 옮길 때 rename만으로 끝나게 한다.
   */
  uploadTmpDir: string;
  /** [Phase 2] 쓰기 Tool 원본 백업 */
  backupsDir: string;
  /** [Phase 2] SQLite DB 파일 */
  databaseFile: string;
  /** [Phase 2] Tesseract 실행 파일·학습 데이터 */
  tesseractPath: string;
  tessdataDir: string;
  /** [Phase 4] 플러그인 폴더 */
  pluginsDir: string;
  /** [Phase 4] 평가 세트 폴더 */
  evalDir: string;
}

/** [Phase 3] 관리자 정책 공급자 (PolicyService가 구현) */
export interface ConfigOverlaySource {
  /** 값이 바뀔 때마다 증가하는 번호 (캐시 무효화) */
  version(): number;
  /** 설정 파일 위에 덮어쓸 부분 설정 (없으면 null) */
  overlay(): Record<string, unknown> | null;
  /** 사용자가 바꿀 수 없게 잠근 실행 제한 항목 */
  locked(): readonly LimitKey[];
}

/** 객체 깊은 병합 (배열·원시값은 덮어씀) */
export function deepMerge(base: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    const current = result[key];
    const bothObjects =
      value !== null && typeof value === "object" && !Array.isArray(value) &&
      current !== null && typeof current === "object" && !Array.isArray(current);
    result[key] = bothObjects
      ? deepMerge(current as Record<string, unknown>, value as Record<string, unknown>)
      : value;
  }
  return result;
}

export class ConfigService {
  private overlaySource: ConfigOverlaySource | null = null;
  private cache: { file: AgentConfig; version: number; value: AgentConfig } | null = null;

  constructor(private readonly repository: ConfigRepository) {}

  /** [Phase 3] 관리자 정책 공급자 연결 (컨테이너에서 PolicyService 생성 후 호출) */
  setOverlaySource(source: ConfigOverlaySource): void {
    this.overlaySource = source;
    this.cache = null;
  }

  /** 설정 파일만의 값 (관리자 정책 적용 전) */
  getFileConfig(): AgentConfig {
    return this.repository.load();
  }

  /** 유효 설정 (설정 파일 + 관리자 정책) */
  get(): AgentConfig {
    const file = this.repository.load();
    const version = this.overlaySource?.version() ?? 0;
    if (this.cache && this.cache.file === file && this.cache.version === version) return this.cache.value;

    const overlay = this.overlaySource?.overlay();
    let value = file;
    if (overlay) {
      // 정책이 잘못되어도(예: 저장 후 설정 파일 범위가 바뀜) 서비스가 멈추지 않도록 실패 시 파일 값 사용
      const merged = agentConfigSchema.safeParse(deepMerge(file as unknown as Record<string, unknown>, overlay));
      if (merged.success) value = merged.data;
      else console.error("[config] 관리자 정책 적용 실패 – 설정 파일 값을 사용합니다:", merged.error.issues);
    }
    this.cache = { file, version, value };
    return value;
  }

  /** 설정 파일 위치 */
  get sourcePath(): string {
    return this.repository.sourcePath;
  }

  /**
   * 설정 파일 오류 (실행 중 잘못 고쳐 마지막 정상 설정으로 동작 중일 때의 원인, 정상이면 null)
   * 관리 화면·상태 API에서 "설정 파일을 고쳐야 함"을 알리는 데 쓴다.
   */
  fileError(): string | null {
    return this.repository.loadError?.() ?? null;
  }

  /** 잠긴 실행 제한 항목 */
  lockedLimits(): readonly LimitKey[] {
    return this.overlaySource?.locked() ?? [];
  }

  /** 설정의 상대 경로들을 절대 경로로 변환 */
  getPaths(): ResolvedPaths {
    const config = this.get();
    const documentsDir = resolveFromRoot(config.paths.documentsDir);
    return {
      modelsDir: resolveFromRoot(config.paths.modelsDir),
      workspaceDir: resolveFromRoot(config.paths.workspaceDir),
      logsDir: resolveFromRoot(config.paths.logsDir),
      cpuBinDir: resolveFromRoot(config.runtime.cpuBinDir),
      cudaBinDir: resolveFromRoot(config.runtime.cudaBinDir),
      duckdbExtensionDir: resolveFromRoot(config.data.extensionDir),
      documentsDir,
      uploadTmpDir: path.join(path.dirname(documentsDir), "tmp", "uploads"),
      backupsDir: resolveFromRoot(config.paths.backupsDir),
      databaseFile: config.paths.databaseFile === ":memory:" ? ":memory:" : resolveFromRoot(config.paths.databaseFile),
      tesseractPath: resolveFromRoot(config.ocr.tesseractPath),
      tessdataDir: resolveFromRoot(config.ocr.tessdataDir),
      pluginsDir: resolveFromRoot(config.plugins.dir),
      evalDir: resolveFromRoot(config.eval.dir),
    };
  }

  /**
   * 이번 실행에 실제 적용할 상한을 계산한다.
   *   요청값 → (없으면) 사용자 개인 기본값 → (없으면) 정책 값
   *   모든 값은 정책 값(상한)을 넘지 않도록 min()으로 자르고, 잠긴 항목은 항상 정책 값을 쓴다.
   *   temperature는 "상한"이 아니라 선택 값이므로 범위(0~2) 안에서 그대로 쓴다(잠금 시 정책 값).
   */
  resolveLimits(override?: RunLimitsOverride, userDefaults?: RunLimitsOverride | null): EffectiveLimits {
    const { agent, llm } = this.get();
    const locked = new Set(this.lockedLimits());
    const pick = (key: LimitKey): number | undefined =>
      locked.has(key) ? undefined : (override?.[key] ?? userDefaults?.[key] ?? undefined);
    const clamp = (key: LimitKey, max: number): number => {
      const requested = pick(key);
      return requested === undefined ? max : Math.min(requested, max);
    };

    return {
      maxIterations: clamp("maxIterations", agent.maxIterations),
      maxToolCallsPerIteration: agent.maxToolCallsPerIteration,
      maxTotalToolCalls: clamp("maxTotalToolCalls", agent.maxTotalToolCalls),
      maxGeneratedTokens: clamp("maxGeneratedTokens", agent.maxGeneratedTokens),
      maxTotalTokens: clamp("maxTotalTokens", agent.maxTotalTokens),
      maxWallTimeSec: clamp("maxWallTimeSec", agent.maxWallTimeSec),
      maxTokensPerResponse: clamp("maxTokensPerResponse", llm.maxTokensPerResponse),
      temperature: pick("temperature") ?? llm.temperature,
    };
  }
}
