/**
 * PolicyService – 관리자 정책·사용자 개인 설정 (설계서 §9.1 설정 계층 3·4단계) – [Phase 3]
 * =============================================================================
 * 관리자 정책
 *   - 설정 파일을 직접 고치지 않고 관리 화면에서 실행 상한·잠금·쉘 사용 여부 등을 바꾼다.
 *   - 저장 전에 "설정 파일 + 새 정책"을 전체 스키마로 검증해, 잘못된 정책이 저장되지 않게 한다.
 *   - ConfigService의 overlay 공급자 역할을 해서 저장 즉시 모든 서비스에 반영된다.
 *
 * 사용자 개인 설정
 *   - 사용자가 자주 쓰는 실행 제한을 기본값으로 저장한다. 정책 상한을 넘는 값·잠긴 항목은 거부한다.
 */
import { adminPolicySchema, userSettingsSchema, type AdminPolicy, type LimitKey, type UserSettings } from "@/shared/schemas/admin";
import { agentConfigSchema } from "@/shared/schemas/config";
import type { AuthUser } from "@/shared/schemas/auth";
import { AppError } from "../errors";
import { formatZodIssues } from "../http/api-response";
import type { AuditRepository } from "../repositories/audit-repository";
import type { SettingsRepository } from "../repositories/settings-repository";
import { deepMerge, type ConfigOverlaySource, type ConfigService } from "./config-service";

const POLICY_KEY = "admin_policy";

/** 관리자 정책 → 설정 덮어쓰기 객체 */
export function policyToOverlay(policy: AdminPolicy): Record<string, unknown> {
  const { maxTokensPerResponse, temperature, ...agent } = policy.limits;
  return {
    agent,
    llm: { maxTokensPerResponse, temperature, fastModelId: policy.fastModelId, qualityModelId: policy.qualityModelId },
    ...(policy.embeddingModelId ? { embedding: { modelId: policy.embeddingModelId } } : {}),
    ...(policy.shellMode ? { shell: { mode: policy.shellMode } } : {}),
    ...(policy.gatewayMaxRequestsPerMinute !== undefined ? { gateway: { maxRequestsPerMinute: policy.gatewayMaxRequestsPerMinute } } : {}),
    ...(policy.defaultDailyTokenQuota !== undefined ? { users: { defaultDailyTokenQuota: policy.defaultDailyTokenQuota } } : {}),
  };
}

export class PolicyService implements ConfigOverlaySource {
  constructor(
    private readonly configService: ConfigService,
    private readonly settings: SettingsRepository,
    private readonly audit: AuditRepository,
  ) {}

  // ---- ConfigOverlaySource ----------------------------------------------------

  version(): number {
    return this.settings.changeVersion;
  }

  overlay(): Record<string, unknown> | null {
    const policy = this.getPolicy();
    return policyToOverlay(policy);
  }

  locked(): readonly LimitKey[] {
    return this.getPolicy().locked;
  }

  // ---- 관리자 정책 --------------------------------------------------------------

  getPolicy(): AdminPolicy {
    const parsed = adminPolicySchema.safeParse(this.settings.get(POLICY_KEY) ?? {});
    return parsed.success ? parsed.data : adminPolicySchema.parse({});
  }

  setPolicy(actor: AuthUser, input: AdminPolicy): AdminPolicy {
    const policy = adminPolicySchema.parse(input);
    // 설정 파일 값과 합친 결과가 전체 스키마를 통과하는지 미리 확인
    const merged = agentConfigSchema.safeParse(
      deepMerge(this.configService.getFileConfig() as unknown as Record<string, unknown>, policyToOverlay(policy)),
    );
    if (!merged.success) {
      throw new AppError("VALIDATION_ERROR", "정책 값이 설정 범위를 벗어났습니다.", formatZodIssues(merged.error));
    }
    const before = this.getPolicy();
    this.settings.set(POLICY_KEY, policy, actor.id);
    this.audit.add({ userId: actor.id, kind: "admin", action: "policy.update", ok: true, detail: { before, after: policy } });
    return policy;
  }

  // ---- 사용자 개인 설정 ----------------------------------------------------------

  getUserSettings(userId: string): UserSettings {
    const parsed = userSettingsSchema.safeParse(this.settings.getUserSettings(userId) ?? {});
    return parsed.success ? parsed.data : {};
  }

  /** 저장: 정책 상한 초과·잠긴 항목은 오류 */
  setUserSettings(user: AuthUser, input: UserSettings): UserSettings {
    const settings = userSettingsSchema.parse(input);
    const max = this.configService.resolveLimits();
    const locked = new Set(this.locked());
    const problems: string[] = [];
    for (const [key, value] of Object.entries(settings) as [LimitKey, number | undefined][]) {
      if (value === undefined) continue;
      if (locked.has(key)) problems.push(`${key}: 관리자가 잠근 항목입니다.`);
      else if (key !== "temperature" && value > max[key]) problems.push(`${key}: 정책 상한(${max[key]})보다 큽니다.`);
    }
    if (problems.length > 0) throw new AppError("VALIDATION_ERROR", problems.join(" / "));
    this.settings.setUserSettings(user.id, settings);
    return settings;
  }
}
