/**
 * ApiKeyService – 사용자별 API 키 (IDE 게이트웨이·MCP) – [Phase 3]
 * =============================================================================
 * 설계서 §6.1
 *   - 사용자가 화면에서 직접 발급한다. 원문 키는 발급할 때 한 번만 보여 주고 DB에는 SHA-256만 저장한다.
 *   - 키마다 이름·권한 범위(scope)·만료일(기본 90일)을 둔다. 언제든 폐기할 수 있다.
 *   - 일반 사용자는 관리자가 허용한 범위(gateway.userAllowedScopes)만 넣을 수 있다.
 *   - 사용할 때마다 마지막 사용 시각·IP를 기록한다(감사).
 *
 * 설정 파일의 gateway.apiKeySha256(Phase 1 방식)도 계속 인정하며, 이 키는 관리자 권한·전체 범위로 본다.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { apiKeyScopeSchema, type ApiKeyInfo, type ApiKeyScope, type AuthUser, type CreateApiKeyInput } from "@/shared/schemas/auth";
import { AppError } from "../errors";
import type { AuditRepository } from "../repositories/audit-repository";
import { toAuthUser, type UserRepository } from "../repositories/user-repository";
import type { AuthService } from "./auth-service";
import type { ConfigService } from "./config-service";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
/** 모든 권한 범위 ([Phase 4] models:completion 포함) */
const ALL_SCOPES: ApiKeyScope[] = [...apiKeyScopeSchema.options];

/** API 키로 확인한 요청 주체 */
export interface ApiPrincipal {
  user: AuthUser;
  /** DB 키 ID (설정 파일 키·키 없는 단일 모드면 null) */
  apiKeyId: string | null;
  scopes: ApiKeyScope[];
}

export class ApiKeyService {
  constructor(
    private readonly configService: ConfigService,
    private readonly users: UserRepository,
    private readonly audit: AuditRepository,
    private readonly auth: AuthService,
  ) {}

  /** 발급 → 원문 키 (한 번만 반환) */
  create(owner: AuthUser, input: CreateApiKeyInput): { key: string; info: ApiKeyInfo } {
    const { gateway } = this.configService.get();
    if (owner.role !== "admin") {
      const notAllowed = input.scopes.filter((s) => !gateway.userAllowedScopes.includes(s));
      if (notAllowed.length > 0) {
        throw new AppError("POLICY_VIOLATION", `허용되지 않은 권한입니다: ${notAllowed.join(", ")}`);
      }
    }
    const key = `lak_${randomBytes(32).toString("base64url")}`;
    const id = randomUUID();
    const days = input.expiresInDays ?? gateway.apiKeyDefaultExpiryDays;
    this.users.createApiKey({
      id,
      userId: owner.id,
      name: input.name,
      keyHash: sha256(key),
      prefix: key.slice(0, 8),
      scopes: [...new Set(input.scopes)],
      expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
    });
    this.audit.add({ userId: owner.id, kind: "auth", action: "api_key.create", target: input.name, ok: true, detail: { scopes: input.scopes, days } });
    return { key, info: this.users.findApiKey(id)! };
  }

  /** 목록: 일반 사용자는 본인 것, 관리자는 all=true면 전체 */
  list(user: AuthUser, all = false): ApiKeyInfo[] {
    return this.users.listApiKeys(user.role === "admin" && all ? undefined : user.id);
  }

  revoke(user: AuthUser, id: string): void {
    const key = this.users.findApiKey(id);
    if (!key || (key.userId !== user.id && user.role !== "admin")) throw new AppError("NOT_FOUND", "API 키를 찾을 수 없습니다.");
    this.users.revokeApiKey(id);
    this.audit.add({ userId: user.id, kind: "auth", action: "api_key.revoke", target: `${key.username}/${key.name}`, ok: true });
  }

  /**
   * 요청의 Bearer 토큰 확인
   * @returns 주체. 토큰이 없고 키가 필수가 아니면(단일 모드) 기본 관리자, 키가 필수인데 없거나 틀리면 오류.
   *          토큰을 보냈는데 틀리면 단일 모드에서도 오류다.
   */
  authenticate(token: string | null, ip: string): ApiPrincipal {
    const { gateway, mode } = this.configService.get();
    const keyRequired = gateway.requireApiKey || mode === "multi";

    if (token) {
      const hash = sha256(token);
      // 1) DB에 발급된 사용자 키
      const key = this.users.findApiKeyByHash(hash);
      if (key) {
        const user = this.users.findById(key.userId);
        if (key.revokedAt) throw new AppError("UNAUTHORIZED", "폐기된 API 키입니다.");
        if (new Date(key.expiresAt) < new Date()) throw new AppError("UNAUTHORIZED", "만료된 API 키입니다. 새로 발급하세요.");
        if (!user || user.disabled) throw new AppError("UNAUTHORIZED", "비활성화된 사용자의 API 키입니다.");
        this.users.touchApiKey(key.id, ip);
        // 일반 사용자의 키는 지금 허용된 범위만 쓴다. (관리자였다가 강등된 사용자의 키,
        // 관리자가 허용 범위를 줄인 뒤에도 남은 키가 예전 권한을 계속 쓰지 못하게 하는 이중 장치)
        const scopes = user.role === "admin" ? key.scopes : key.scopes.filter((s) => gateway.userAllowedScopes.includes(s));
        return { user: toAuthUser(user), apiKeyId: key.id, scopes };
      }
      // 2) 설정 파일에 등록된 키 (관리자 권한)
      if (gateway.apiKeySha256.includes(hash)) {
        return { user: this.auth.localAdmin(), apiKeyId: null, scopes: ALL_SCOPES };
      }
      // 토큰을 보냈는데 맞는 키가 없으면 모드와 관계없이 거부한다.
      // (단일 모드에서 아무 문자열이나 넣어도 관리자 전체 권한이 되던 문제 – 틀린 키는 오타·폐기 키·공격 중 하나다)
      throw new AppError("UNAUTHORIZED", "API 키가 올바르지 않습니다.");
    }
    if (keyRequired) throw new AppError("UNAUTHORIZED", "API 키가 필요합니다(Authorization: Bearer <키>).");
    // 단일 모드 + 키 선택: 이 PC의 관리자로 간주
    return { user: this.auth.localAdmin(), apiKeyId: null, scopes: ALL_SCOPES };
  }

  /** 권한 범위 확인 */
  static requireScope(principal: ApiPrincipal, scope: ApiKeyScope): void {
    if (!principal.scopes.includes(scope)) {
      throw new AppError("POLICY_VIOLATION", `이 API 키에는 '${scope}' 권한이 없습니다.`);
    }
  }
}
