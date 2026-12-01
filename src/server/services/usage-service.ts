/**
 * UsageService – 사용자별 일일 토큰 한도 (설계서 §9.2 user.dailyTokenQuota) – [Phase 3]
 * =============================================================================
 * 오늘(서버 로컬 시간 0시부터) 사용한 토큰 = 웹 Agent 실행 토큰 + IDE 게이트웨이 토큰
 * 한도 = 사용자별 값(관리 화면) → 없으면 users.defaultDailyTokenQuota (0 = 무제한)
 * 한도에 도달하면 새 실행·요청을 RATE_LIMITED로 거부한다. (진행 중인 실행은 끝까지 수행)
 */
import type { AuthUser } from "@/shared/schemas/auth";
import { AppError } from "../errors";
import type { AuditRepository } from "../repositories/audit-repository";
import type { UserRepository } from "../repositories/user-repository";
import type { ConfigService } from "./config-service";

/** 오늘 0시(서버 로컬 시간)의 ISO 문자열 */
export function startOfToday(now = new Date()): string {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return day.toISOString();
}

export class UsageService {
  constructor(
    private readonly configService: ConfigService,
    private readonly users: UserRepository,
    private readonly audit: AuditRepository,
  ) {}

  /** 사용자의 일일 한도 (0 = 무제한) */
  quotaOf(userId: string): number {
    const user = this.users.findById(userId);
    return user?.dailyTokenQuota ?? this.configService.get().users.defaultDailyTokenQuota;
  }

  /** 오늘 사용량과 한도 */
  today(userId: string): { used: number; quota: number } {
    return { used: this.audit.tokensSince(userId, startOfToday()), quota: this.quotaOf(userId) };
  }

  /** 한도를 넘었으면 오류 */
  assertWithinQuota(user: AuthUser): void {
    const { used, quota } = this.today(user.id);
    if (quota > 0 && used >= quota) {
      throw new AppError(
        "RATE_LIMITED",
        `오늘 사용할 수 있는 토큰(${quota.toLocaleString("ko-KR")})을 모두 썼습니다. 내일 다시 사용하거나 관리자에게 한도 조정을 요청하세요.`,
      );
    }
  }
}
