/**
 * 요청 인증 도우미 (Controller 계층) – [Phase 3]
 * =============================================================================
 * 모든 /api/* Route Handler는 requireUser()로 요청한 사용자를 확인한다.
 *
 * 접속자 IP
 *   Next.js Route Handler는 접속자 IP를 알 수 없으므로, 운영 서버(scripts/server.mjs)가
 *   소켓의 실제 주소를 "x-laa-client-ip" 헤더에 넣어 준다. 이 헤더는 서버가 항상 덮어쓰므로
 *   클라이언트가 위조할 수 없다.
 *   헤더가 없을 때
 *     - 개발(next dev): 127.0.0.1에만 열리므로 이 PC(127.0.0.1)로 본다.
 *     - 운영(NODE_ENV=production): scripts/server.mjs를 거치지 않고 .next/standalone/server.js를
 *       직접 실행한 경우다. 접속자를 알 수 없으므로 "unknown"으로 보고, 이 PC 전용 권한
 *       (최초 관리자 설정 등)을 주지 않는다. (unknown은 루프백이 아니므로 isLoopback()이 false)
 *
 * CSRF 방어
 *   세션 쿠키는 SameSite=Strict라 다른 사이트에서 보내는 요청에 붙지 않는다.
 *   추가로 상태를 바꾸는 요청(POST·PUT·PATCH·DELETE)은 Origin 헤더가 있으면 Host와 같아야 한다.
 */
import type { AuthUser } from "@/shared/schemas/auth";
import { getContainer } from "../container";
import { AppError } from "../errors";
import { SESSION_COOKIE } from "../services/auth-service";

/** 운영 서버가 넣어 주는 접속자 IP 헤더 */
export const CLIENT_IP_HEADER = "x-laa-client-ip";

/** 접속자를 알 수 없을 때의 IP 값 (운영 모드에서 헤더 없음) */
export const UNKNOWN_CLIENT_IP = "unknown";

/** 헤더 읽기만 필요하므로 Headers와 next/headers의 ReadonlyHeaders를 모두 받는다. */
export interface HeaderReader {
  get(name: string): string | null;
}

/** 접속자 IP (헤더가 없으면 개발: 이 PC / 운영: unknown) */
export function clientIpOf(headers: HeaderReader): string {
  const value = headers.get(CLIENT_IP_HEADER)?.trim();
  if (value) return value;
  return process.env.NODE_ENV === "production" ? UNKNOWN_CLIENT_IP : "127.0.0.1";
}

/** Cookie 헤더에서 세션 토큰 꺼내기 */
export function sessionTokenOf(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) return decodeURIComponent(rest.join("="));
  }
  return null;
}

/** 요청 문맥 */
export interface RequestContext {
  user: AuthUser;
  ip: string;
}

/** 상태 변경 요청의 Origin 검사 */
function checkOrigin(request: Request): void {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
  const origin = request.headers.get("origin");
  if (!origin) return;
  const host = request.headers.get("host");
  try {
    if (host && new URL(origin).host === host) return;
  } catch {
    // 잘못된 Origin
  }
  throw new AppError("POLICY_VIOLATION", "다른 사이트에서 보낸 요청은 처리하지 않습니다.");
}

/**
 * 로그인 사용자 확인 (없으면 401, 관리자 전용인데 일반 사용자면 403)
 * 단일 사용자 모드에서는 항상 기본 관리자로 통과한다.
 */
export function requireUser(request: Request, options: { admin?: boolean } = {}): RequestContext {
  checkOrigin(request);
  const ip = clientIpOf(request.headers);
  const user = getContainer().authService.authenticate(sessionTokenOf(request.headers.get("cookie")), ip);
  if (!user) throw new AppError("UNAUTHORIZED", "로그인이 필요합니다.");
  if (options.admin && user.role !== "admin") throw new AppError("POLICY_VIOLATION", "관리자만 사용할 수 있습니다.");
  return { user, ip };
}

/** 세션 쿠키 Set-Cookie 값 (HTTP 운영이므로 Secure는 붙이지 않음 – 설계서 §6.2 수용 위험) */
export function sessionCookie(token: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}`;
}

/** 세션 쿠키 삭제 */
export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}
