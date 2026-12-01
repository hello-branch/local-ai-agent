/**
 * 관리 화면 레이아웃 (관리자 전용) – [Phase 3]
 * =============================================================================
 * 관리자가 아니면 채팅 화면으로 돌려보낸다. 관리 메뉴(대시보드·모델·사용자·정책·감사)를 공통으로 보여 준다.
 * (관리 API는 서버에서 다시 관리자 권한을 확인한다)
 */
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { AdminShell } from "@/components/admin/admin-shell";
import { getContainer } from "@/server/container";
import { clientIpOf } from "@/server/http/auth";
import { SESSION_COOKIE } from "@/server/services/auth-service";

export const dynamic = "force-dynamic";

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);
  // API와 같은 규칙으로 접속 IP를 정한다(운영에서 헤더가 없으면 unknown) – 세션 발급 IP와 같아야 함
  const ip = clientIpOf(headerStore);
  const user = getContainer().authService.authenticate(cookieStore.get(SESSION_COOKIE)?.value ?? null, ip);
  if (!user) redirect("/login");
  if (user.role !== "admin") redirect("/");
  return <AdminShell>{children}</AdminShell>;
}
