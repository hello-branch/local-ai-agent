/**
 * AuthService – 로그인·세션·최초 관리자 설정 (설계서 §6) – [Phase 3]
 * =============================================================================
 * 운영 모드별 동작
 *   - single : 로그인 없이 기본 관리자(admin)로 동작한다. (이 PC에서만 접속 가능)
 *   - multi  : 로그인 필수. 세션 쿠키로 사용자를 식별한다.
 *
 * 세션 (HTTP 운영 보완책, 설계서 §6.2)
 *   - 토큰: 32바이트 무작위 값. 브라우저에는 원문(HttpOnly·SameSite=Strict 쿠키), DB에는 SHA-256만 저장
 *   - 최대 유지 users.sessionHours(기본 8시간), 무활동 users.idleMinutes(기본 60분)
 *   - 발급 IP에 묶는다: 다른 IP에서 같은 쿠키를 쓰면 무효 (같은 네트워크에서 탈취된 쿠키 재사용 완화)
 *   - 연속 로그인 실패 users.maxLoginAttempts회(기본 5) → users.lockMinutes분(기본 10) 잠금
 *
 * 로그인 정보 노출·대입 공격 방어
 *   - 없는 사용자도 더미 해시로 scrypt를 한 번 돌린다 → 응답 시간으로 계정 존재 여부를 알 수 없게
 *   - "잠김" 안내는 비밀번호가 맞았을 때만 보여 준다 → 아무나 계정 존재·잠김 여부를 알아내지 못하게
 *   - 접속 IP별 실패 횟수 제한(users.loginIpMaxFailures회/users.loginIpWindowMin분, 기본 10회/10분) → 계정 잠금에만 기대지 않고
 *     원격 대입 속도를 늦춘다. (계정 확인보다 먼저 검사)
 *   - 계정 잠금은 누구나 일부러 걸 수 있으므로(관리자 계정 잠금 = 서비스 거부),
 *     서버 PC(루프백)에서 올바른 비밀번호를 넣으면 잠금과 관계없이 로그인할 수 있다.
 *
 * 최초 관리자: 처음 시작하면 비밀번호 없는 기본 관리자(admin)가 만들어진다.
 *   다중 사용자 모드로 쓰려면 이 PC(127.0.0.1)에서 접속해 관리자 비밀번호를 설정한다.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AuthUser } from "@/shared/schemas/auth";
import { hashPassword, verifyPassword } from "../auth/password";
import { AppError } from "../errors";
import type { AuditRepository } from "../repositories/audit-repository";
import { toAuthUser, type UserRepository } from "../repositories/user-repository";
import type { ConfigService } from "./config-service";

/** 세션 쿠키 이름 */
export const SESSION_COOKIE = "laa_session";
/** 기본 관리자 사용자 이름 */
export const DEFAULT_ADMIN_USERNAME = "admin";
/** last_seen_at 갱신 간격 (매 요청마다 DB에 쓰지 않도록) */
const TOUCH_INTERVAL_MS = 60_000;

/** 루프백(이 PC) 주소인지 */
export function isLoopback(ip: string): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" || ip === "localhost";
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export class AuthService {
  /** IP별 최근 로그인 실패 시각 (슬라이딩 윈도우) */
  private readonly ipFailures = new Map<string, number[]>();
  /**
   * 없는 사용자·비밀번호 없는 계정용 더미 해시 (임의 비밀번호의 scrypt 해시)
   * 실제 해시와 같은 매개변수로 만들어 검증 시간이 같게 한다. 시작할 때 미리 만들어 둔다.
   */
  private readonly dummyHash: Promise<string>;

  constructor(
    private readonly configService: ConfigService,
    private readonly users: UserRepository,
    private readonly audit: AuditRepository,
    private readonly now: () => number = Date.now,
  ) {
    this.ensureDefaultAdmin();
    this.dummyHash = hashPassword(randomBytes(16).toString("hex"));
  }

  /** 다중 사용자 모드인지 */
  get multiUser(): boolean {
    return this.configService.get().mode === "multi";
  }

  /** 사용자가 하나도 없으면 비밀번호 없는 기본 관리자를 만든다. */
  private ensureDefaultAdmin(): void {
    if (this.users.count() > 0) return;
    this.users.create({
      id: randomUUID(),
      username: DEFAULT_ADMIN_USERNAME,
      displayName: "관리자",
      passwordHash: null,
      role: "admin",
      dailyTokenQuota: null,
    });
  }

  /**
   * 단일 사용자 모드(화면·IDE)와 설정 파일 API 키(gateway.apiKeySha256)가 쓰는 관리자
   * 활성 관리자(role=admin, 비활성 아님)만 고른다. 이름이 admin인 계정을 우선하고, 없으면 가장 먼저 만든 활성 관리자.
   * (다중 모드에서 강등·비활성화된 admin 계정이 전체 권한으로 계속 쓰이던 문제 수정)
   * 활성 관리자는 UserService가 마지막 한 명을 강등·비활성화하지 못하게 막으므로 보통 항상 있다.
   */
  localAdmin(): AuthUser {
    const active = this.users.list().filter((u) => u.role === "admin" && !u.disabled);
    const admin = active.find((u) => u.username === DEFAULT_ADMIN_USERNAME) ?? active[0];
    if (!admin) {
      throw new AppError(
        "INTERNAL_ERROR",
        "사용할 수 있는 관리자 계정이 없습니다(모든 관리자가 강등·비활성화됨). 다중 사용자 모드에서 서버 PC(127.0.0.1)로 접속해 최초 관리자 설정을 다시 하세요.",
      );
    }
    return toAuthUser(admin);
  }

  /**
   * 최초 관리자 설정에서 비밀번호를 받을 계정
   * scripts/lib/admin-reset.mjs의 setupTarget과 같은 규칙: 관리자 중 admin → 활성 관리자 → 첫 관리자.
   * 설정하면서 비활성 상태를 풀어 주므로 비활성 관리자도 대상이 될 수 있다(강등된 일반 사용자는 제외).
   */
  private setupTarget(): AuthUser {
    const admins = this.users.list().filter((u) => u.role === "admin");
    const target =
      admins.find((u) => u.username === DEFAULT_ADMIN_USERNAME) ?? admins.find((u) => !u.disabled) ?? admins[0];
    if (!target) throw new AppError("INTERNAL_ERROR", "관리자 계정을 찾을 수 없습니다.");
    return toAuthUser(target);
  }

  /** 최초 설정이 필요한지 (비밀번호가 있는 활성 관리자가 없음) */
  needsSetup(): boolean {
    return !this.users.list().some((u) => u.role === "admin" && u.hasPassword && !u.disabled);
  }

  /**
   * 최초 관리자 비밀번호 설정. 이 PC에서 접속한 경우에만 허용한다.
   * (사내망의 다른 PC가 먼저 관리자 권한을 가져가는 것을 막기 위함)
   */
  async setupAdmin(displayName: string, password: string, ip: string): Promise<{ token: string; user: AuthUser }> {
    if (!this.needsSetup()) throw new AppError("CONFLICT", "이미 관리자 비밀번호가 설정되어 있습니다.");
    if (!isLoopback(ip)) throw new AppError("UNAUTHORIZED", "최초 관리자 설정은 서버 PC(127.0.0.1)에서만 할 수 있습니다.");
    const admin = this.setupTarget();
    this.users.update(admin.id, { displayName, passwordHash: await hashPassword(password), disabled: false });
    this.audit.add({ userId: admin.id, kind: "auth", action: "setup_admin", ok: true, ip });
    return { token: this.createSession(admin.id, ip), user: { ...admin, displayName } };
  }

  /**
   * IP별 로그인 실패 제한 (users.loginIpMaxFailures회 / users.loginIpWindowMin분, 기본 10회/10분)
   * 설정 파일 변경이 다음 로그인 시도부터 반영되도록 호출할 때마다 읽는다.
   * 실패 기록은 메모리에만 보관하므로 재시작하면 초기화된다.
   */
  private ipThrottlePolicy(): { maxFailures: number; windowMs: number } {
    const { users } = this.configService.get();
    return { maxFailures: users.loginIpMaxFailures, windowMs: users.loginIpWindowMin * 60_000 };
  }

  /** IP의 최근 실패 시각 (윈도우 밖은 버림) */
  private recentIpFailures(ip: string): number[] {
    const now = this.now();
    const { windowMs } = this.ipThrottlePolicy();
    const recent = (this.ipFailures.get(ip) ?? []).filter((t) => now - t < windowMs);
    if (recent.length > 0) this.ipFailures.set(ip, recent);
    else this.ipFailures.delete(ip);
    return recent;
  }

  /** IP별 실패 제한 초과면 RATE_LIMITED (계정 확인보다 먼저 호출) */
  private assertIpNotThrottled(ip: string, username: string): void {
    const recent = this.recentIpFailures(ip);
    const { maxFailures, windowMs } = this.ipThrottlePolicy();
    if (recent.length < maxFailures) return;
    // 가장 오래된 실패가 창 밖으로 밀려나는 시점까지 기다리면 된다
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (this.now() - recent[recent.length - maxFailures]!)) / 1000));
    this.audit.add({ userId: null, kind: "auth", action: "login", target: username, ok: false, ip, detail: { reason: "ip_throttled" } });
    throw new AppError(
      "RATE_LIMITED",
      `이 주소에서 로그인 실패가 너무 많습니다. ${Math.ceil(retryAfterSec / 60)}분 뒤에 다시 시도하세요.`,
      { retryAfterSec },
    );
  }

  /** IP 실패 1회 기록 */
  private recordIpFailure(ip: string): void {
    const recent = this.recentIpFailures(ip);
    recent.push(this.now());
    this.ipFailures.set(ip, recent);
    // 오래된 IP가 쌓이지 않도록 가끔 정리
    if (this.ipFailures.size > 1_000) {
      for (const key of [...this.ipFailures.keys()]) this.recentIpFailures(key);
    }
  }

  /** 로그인 → 세션 토큰 */
  async login(username: string, password: string, ip: string): Promise<{ token: string; user: AuthUser }> {
    const { users: policy } = this.configService.get();
    // 1) IP별 실패 제한 – 계정 확인 전에 검사해 계정 존재 여부와 무관하게 대입 속도를 늦춘다.
    this.assertIpNotThrottled(ip, username);

    const user = this.users.findByUsername(username.trim().toLowerCase());
    // 사용자 존재 여부를 알 수 없도록 같은 오류 문구를 쓴다.
    const invalid = new AppError("UNAUTHORIZED", "사용자 이름 또는 비밀번호가 올바르지 않습니다.");
    const usable = Boolean(user && user.passwordHash && !user.disabled);

    // 2) 없는 사용자·비활성 계정도 더미 해시로 scrypt를 돌려 응답 시간을 같게 한다.
    const passwordOk = await verifyPassword(password, usable && user?.passwordHash ? user.passwordHash : await this.dummyHash);

    if (!user || !usable) {
      this.recordIpFailure(ip);
      this.audit.add({ userId: user?.id ?? null, kind: "auth", action: "login", target: username, ok: false, ip });
      throw invalid;
    }

    const locked = Boolean(user.lockedUntil && new Date(user.lockedUntil).getTime() > this.now());
    if (!passwordOk) {
      this.recordIpFailure(ip);
      // 잠긴 동안의 실패는 잠금 시간을 늘리지 않는다(이전 동작과 같음). 잠김 여부도 알려 주지 않는다.
      const lock = !locked && user.failedAttempts + 1 >= policy.maxLoginAttempts
        ? new Date(this.now() + policy.lockMinutes * 60_000).toISOString()
        : null;
      if (!locked) this.users.recordLoginFailure(user.id, lock);
      this.audit.add({ userId: user.id, kind: "auth", action: "login", ok: false, ip, detail: { locked: Boolean(lock) || locked } });
      throw invalid;
    }

    // 3) 비밀번호가 맞았을 때만 잠김 상태를 알린다. 단, 서버 PC(루프백)에서는 잠금을 무시한다(관리자 잠금 DoS 방지).
    if (locked && !isLoopback(ip)) {
      this.audit.add({ userId: user.id, kind: "auth", action: "login", ok: false, ip, detail: { reason: "locked" } });
      throw new AppError("RATE_LIMITED", `로그인 실패가 많아 잠겼습니다. ${new Date(user.lockedUntil!).toLocaleTimeString("ko-KR")} 이후에 다시 시도하세요.`);
    }

    this.users.recordLoginSuccess(user.id);
    this.audit.add({ userId: user.id, kind: "auth", action: "login", ok: true, ip, ...(locked ? { detail: { lockBypassedLocal: true } } : {}) });
    return { token: this.createSession(user.id, ip), user: toAuthUser(user) };
  }

  /** 세션 생성 → 원문 토큰 (쿠키에 넣음) */
  private createSession(userId: string, ip: string): string {
    const token = randomBytes(32).toString("base64url");
    const now = new Date();
    const { sessionHours } = this.configService.get().users;
    this.users.purgeExpiredSessions(now.toISOString());
    this.users.createSession({
      id: sha256(token),
      userId,
      ip,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + sessionHours * 3_600_000).toISOString(),
      lastSeenAt: now.toISOString(),
    });
    return token;
  }

  logout(token: string | null, ip: string): void {
    if (!token) return;
    const session = this.users.findSession(sha256(token));
    if (session) {
      this.users.deleteSession(session.id);
      this.audit.add({ userId: session.userId, kind: "auth", action: "logout", ok: true, ip });
    }
  }

  /**
   * 요청의 사용자 확인
   * @returns 단일 모드: 항상 기본 관리자 / 다중 모드: 유효한 세션의 사용자, 없으면 null
   */
  authenticate(token: string | null, ip: string): AuthUser | null {
    if (!this.multiUser) return this.localAdmin();
    if (!token) return null;

    const session = this.users.findSession(sha256(token));
    if (!session) return null;
    const now = Date.now();
    const { idleMinutes } = this.configService.get().users;
    const expired =
      new Date(session.expiresAt).getTime() < now || new Date(session.lastSeenAt).getTime() + idleMinutes * 60_000 < now;
    // 발급 IP와 다른 곳에서 쓰면 무효
    if (expired || (session.ip && session.ip !== ip)) {
      this.users.deleteSession(session.id);
      return null;
    }
    const user = this.users.findById(session.userId);
    if (!user || user.disabled) return null;
    if (now - new Date(session.lastSeenAt).getTime() > TOUCH_INTERVAL_MS) {
      this.users.touchSession(session.id, new Date(now).toISOString());
    }
    return toAuthUser(user);
  }

  /** 본인 비밀번호 변경 (다른 세션은 모두 끊는다) */
  async changePassword(userId: string, current: string, next: string, ip: string): Promise<string> {
    const user = this.users.findById(userId);
    if (!user) throw new AppError("NOT_FOUND", "사용자를 찾을 수 없습니다.");
    if (user.passwordHash && !(await verifyPassword(current, user.passwordHash))) {
      throw new AppError("UNAUTHORIZED", "현재 비밀번호가 올바르지 않습니다.");
    }
    this.users.update(userId, { passwordHash: await hashPassword(next) });
    this.users.deleteUserSessions(userId);
    this.audit.add({ userId, kind: "auth", action: "change_password", ok: true, ip });
    return this.createSession(userId, ip);
  }
}
