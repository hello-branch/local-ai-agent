/**
 * UserService – 사용자 관리 (관리자 전용) – [Phase 3]
 * =============================================================================
 * 보호 규칙
 *   - 활성 관리자가 한 명도 남지 않게 만드는 변경(마지막 관리자 강등·비활성화·삭제)은 거부
 *   - 자기 자신은 삭제할 수 없다.
 *   - 비활성화·비밀번호 재설정 시 해당 사용자의 모든 세션을 끊는다.
 *   - 관리자 → 일반 사용자로 강등하면 그 사용자의 API 키 권한을 일반 사용자 허용 범위
 *     (gateway.userAllowedScopes)로 줄이고, 남는 범위가 없는 키는 폐기한다.
 *     비활성화하면 그 사용자의 API 키를 모두 폐기한다. (모두 감사 로그)
 *   - 사용자를 삭제하면 그 사용자의 개인 컬렉션(문서·색인·원본)도 함께 삭제한다.
 *     (소유자 없는 컬렉션이 "공유"로 바뀌어 다른 사람에게 보이는 것을 막기 위함)
 *   - 모든 변경은 감사 로그(kind=admin)에 남긴다.
 */
import { randomUUID } from "node:crypto";
import type { ApiKeyScope, AuthUser, CreateUserInput, UpdateUserInput, UserInfo } from "@/shared/schemas/auth";
import { hashPassword } from "../auth/password";
import { AppError } from "../errors";
import type { AuditRepository } from "../repositories/audit-repository";
import { publicUser, type UserRepository } from "../repositories/user-repository";
import type { ConfigService } from "./config-service";
import type { DocumentService } from "./document-service";

export class UserService {
  constructor(
    private readonly users: UserRepository,
    private readonly audit: AuditRepository,
    private readonly documents: DocumentService,
    /**
     * 일반 사용자 허용 범위(gateway.userAllowedScopes)를 읽기 위한 설정.
     * 없으면(이전 방식으로 생성) 강등 시 허용 범위를 알 수 없으므로 키를 모두 폐기한다(안전한 쪽).
     */
    private readonly configService?: ConfigService,
  ) {}

  list(): UserInfo[] {
    return this.users.list().map(publicUser);
  }

  private get(id: string) {
    const user = this.users.findById(id);
    if (!user) throw new AppError("NOT_FOUND", "사용자를 찾을 수 없습니다.");
    return user;
  }

  /**
   * 변경 후에도 비밀번호가 있는 활성 관리자가 남는지 확인
   * (변경 전에도 그런 관리자가 없었다면 – 최초 설정 전 – 지킬 대상이 없으므로 통과)
   */
  private assertAdminRemains(changedId: string, after: { role?: string; disabled?: boolean; deleted?: boolean }): void {
    const qualified = (u: { role: string; disabled: boolean; hasPassword: boolean }) => u.role === "admin" && !u.disabled && u.hasPassword;
    if (!this.users.list().some(qualified)) return;
    const remaining = this.users.list().filter((u) => {
      if (u.id === changedId) {
        if (after.deleted) return false;
        return (after.role ?? u.role) === "admin" && !(after.disabled ?? u.disabled) && u.hasPassword;
      }
      return u.role === "admin" && !u.disabled && u.hasPassword;
    });
    if (remaining.length === 0) {
      throw new AppError("CONFLICT", "활성 관리자가 최소 한 명은 있어야 합니다.");
    }
  }

  async create(actor: AuthUser, input: CreateUserInput): Promise<UserInfo> {
    if (this.users.findByUsername(input.username)) {
      throw new AppError("CONFLICT", `이미 있는 사용자 이름입니다: ${input.username}`);
    }
    const id = randomUUID();
    this.users.create({
      id,
      username: input.username,
      displayName: input.displayName,
      passwordHash: await hashPassword(input.password),
      role: input.role,
      dailyTokenQuota: input.dailyTokenQuota,
    });
    this.audit.add({ userId: actor.id, kind: "admin", action: "user.create", target: input.username, ok: true, detail: { role: input.role } });
    return publicUser(this.get(id));
  }

  async update(actor: AuthUser, id: string, input: UpdateUserInput): Promise<UserInfo> {
    const user = this.get(id);
    if (input.role !== undefined || input.disabled !== undefined) {
      this.assertAdminRemains(id, { role: input.role, disabled: input.disabled });
    }
    const demoted = user.role === "admin" && input.role === "user";
    const disabling = input.disabled === true && !user.disabled;
    this.users.update(id, {
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.disabled !== undefined ? { disabled: input.disabled } : {}),
      ...(input.dailyTokenQuota !== undefined ? { dailyTokenQuota: input.dailyTokenQuota } : {}),
      ...(input.password !== undefined ? { passwordHash: await hashPassword(input.password) } : {}),
    });
    if (input.disabled || input.password !== undefined) this.users.deleteUserSessions(id);
    if (demoted || disabling) this.restrictApiKeys(actor, id, user.username, disabling ? "disabled" : "demoted");

    const { password: _password, ...logged } = input;
    this.audit.add({
      userId: actor.id,
      kind: "admin",
      action: "user.update",
      target: user.username,
      ok: true,
      detail: { ...logged, passwordReset: input.password !== undefined },
    });
    return publicUser(this.get(id));
  }

  /**
   * 강등·비활성화된 사용자의 API 키 정리
   *   - demoted : 일반 사용자 허용 범위로 줄이고, 남는 범위가 없으면 폐기
   *   - disabled: 모두 폐기 (다시 활성화해도 예전 키가 살아나지 않게)
   * 여러 키를 한 번에 바꾸므로 트랜잭션으로 묶는다.
   */
  private restrictApiKeys(actor: AuthUser, userId: string, username: string, reason: "demoted" | "disabled"): void {
    const allowed: readonly ApiKeyScope[] =
      reason === "disabled" ? [] : (this.configService?.get().gateway.userAllowedScopes ?? []);
    const changes: { name: string; before: ApiKeyScope[]; after: ApiKeyScope[] | null }[] = [];
    this.users.transaction(() => {
      for (const key of this.users.listApiKeys(userId)) {
        if (key.revokedAt) continue;
        const kept = key.scopes.filter((s) => allowed.includes(s));
        if (kept.length === key.scopes.length) continue;
        if (kept.length === 0) {
          this.users.revokeApiKey(key.id);
          changes.push({ name: key.name, before: key.scopes, after: null });
        } else {
          this.users.updateApiKeyScopes(key.id, kept);
          changes.push({ name: key.name, before: key.scopes, after: kept });
        }
      }
    });
    if (changes.length === 0) return;
    this.audit.add({
      userId: actor.id,
      kind: "admin",
      action: "api_key.restrict",
      target: username,
      ok: true,
      detail: { reason, keys: changes },
    });
  }

  async delete(actor: AuthUser, id: string): Promise<void> {
    const user = this.get(id);
    if (actor.id === id) throw new AppError("CONFLICT", "자기 자신은 삭제할 수 없습니다.");
    this.assertAdminRemains(id, { deleted: true });
    // 개인 컬렉션을 먼저 지운다 (원본 파일 포함)
    await this.documents.deleteCollectionsOwnedBy(id);
    this.users.delete(id);
    this.audit.add({ userId: actor.id, kind: "admin", action: "user.delete", target: user.username, ok: true });
  }
}
