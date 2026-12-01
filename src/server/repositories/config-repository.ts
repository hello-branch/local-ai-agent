/**
 * ConfigRepository – 환경설정 저장소
 * =============================================================================
 * 레이어드 아키텍처의 Repository 계층.
 * "설정을 어디서 어떻게 읽는가"만 담당하고, 상한 병합(clamp) 같은 규칙은 ConfigService가 맡는다.
 *
 * Phase 1: config/agent.config.jsonc 파일 1개
 * Phase 3: DB의 관리자 정책(policies), 사용자 설정(user_settings) 계층이 추가된다. (설계서 §9.1)
 */
import { agentConfigSchema, type AgentConfig } from "@/shared/schemas/config";
import { getConfigPath } from "../app-paths";
import { CachedJsoncFile } from "./jsonc-file";

export interface ConfigRepository {
  /** 검증된 최신 설정 */
  load(): AgentConfig;
  /** 설정 파일 경로 (오류 안내용) */
  readonly sourcePath: string;
  /** 설정 파일이 지금 잘못되어 마지막 정상 값으로 동작 중이면 그 오류 메시지 (없으면 null) */
  loadError?(): string | null;
}

/** 파일 기반 구현 */
export class FileConfigRepository implements ConfigRepository {
  private readonly file: CachedJsoncFile<typeof agentConfigSchema>;

  constructor(filePath: string = getConfigPath()) {
    this.file = new CachedJsoncFile(filePath, agentConfigSchema);
  }

  get sourcePath(): string {
    return this.file.path;
  }

  load(): AgentConfig {
    return this.file.get();
  }

  loadError(): string | null {
    return this.file.lastError?.message ?? null;
  }
}

/** 테스트용: 메모리에 있는 설정을 그대로 돌려주는 구현 */
export class InMemoryConfigRepository implements ConfigRepository {
  readonly sourcePath = "(memory)";
  private readonly config: AgentConfig;

  constructor(partial: unknown = {}) {
    // 빈 객체를 넣어도 모든 기본값이 채워진다.
    this.config = agentConfigSchema.parse(partial);
  }

  load(): AgentConfig {
    return this.config;
  }
}
