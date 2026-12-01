/**
 * 로그인이 필요한 화면 공통 레이아웃 – [Phase 3]
 * =============================================================================
 * (app) 그룹의 모든 페이지(채팅·문서·IDE 연동·계정·관리)는 이 레이아웃을 거친다.
 * 서버에서 세션 쿠키와 접속 IP로 사용자를 확인하고, 없으면 /login으로 보낸다.
 *   - 단일 사용자 모드: 항상 기본 관리자로 통과
 *   - 다중 사용자 모드: 유효한 세션이 있어야 통과
 * 확인한 사용자는 CurrentUserProvider로 화면 컴포넌트에 전달한다.
 */
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { CurrentUserProvider } from "@/components/auth/current-user";
import { getContainer } from "@/server/container";
import { clientIpOf } from "@/server/http/auth";
import { SESSION_COOKIE } from "@/server/services/auth-service";

// 요청마다 쿠키를 확인해야 하므로 정적 렌더링을 끈다.
export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);
  // API와 같은 규칙으로 접속 IP를 정한다(운영에서 헤더가 없으면 unknown) – 세션 발급 IP와 같아야 함
  const ip = clientIpOf(headerStore);
  const { authService, configService } = getContainer();
  const user = authService.authenticate(cookieStore.get(SESSION_COOKIE)?.value ?? null, ip);
  if (!user) redirect("/login");

  return <CurrentUserProvider value={{ user, mode: configService.get().mode }}>{children}</CurrentUserProvider>;
}
