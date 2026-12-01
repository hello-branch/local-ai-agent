/**
 * 화면용 설정 요약 (GET /api/config 응답)
 * =============================================================================
 * 채팅 화면의 "실행 제한" 폼이 정책 최대치(유효 설정값)를 입력 최대값으로 쓰기 위해 조회한다.
 * 설정 파일 전체가 아니라 화면에 필요한 값만 담는다. (API 키 해시 등 민감 정보 제외)
 * [Phase 3] 로그인 사용자 정보·잠긴 항목·개인 기본값·오늘 사용량을 함께 담는다.
 */
import type { LimitKey } from "../schemas/admin";
import type { AuthUser } from "../schemas/auth";
import type { RunLimitsOverride } from "../schemas/config";

export interface ConfigSummary {
  mode: "single" | "multi";
  /** 실행 상한 (관리자 정책 반영). 요청에서는 이 값 이하로만 낮출 수 있다. */
  limits: {
    maxIterations: number;
    maxTotalToolCalls: number;
    maxGeneratedTokens: number;
    maxTotalTokens: number;
    maxWallTimeSec: number;
    maxTokensPerResponse: number;
    temperature: number;
  };
  llm: {
    defaultMode: "fast" | "quality";
    fastModelId: string;
    qualityModelId: string;
    contextSize: number;
  };
  gateway: { enabled: boolean; requireApiKey: boolean };
  /** 사용자 작업 폴더 절대 경로 (Tool이 접근할 수 있는 범위) */
  workspaceDir: string;
  /** 설정 파일 경로 (관리자에게만 표시) */
  configPath: string | null;
  /** [Phase 3] 로그인 사용자 */
  user: AuthUser;
  /** [Phase 3] 관리자가 잠근 실행 제한 항목 (사용자가 바꿀 수 없음) */
  lockedLimits: LimitKey[];
  /** [Phase 3] 내 기본 실행 제한 */
  userSettings: RunLimitsOverride;
  /** [Phase 3] 오늘 토큰 사용량과 한도(0 = 무제한) */
  usageToday: { used: number; quota: number };
  /** [Phase 4] IDE 코드 자동완성(/v1/completions) 사용 여부 */
  completionEnabled: boolean;
  /** [Phase 3] 쉘 Tool 사용 여부 */
  shellEnabled: boolean;
}
