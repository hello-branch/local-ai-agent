/**
 * 로그인 페이지 (/login) – [Phase 3]
 * =============================================================================
 * 상태에 따라 다른 화면을 보여 준다(LoginView).
 *   - 이미 로그인됨 / 단일 사용자 모드 → 채팅으로 이동
 *   - 관리자 비밀번호가 아직 없음 → 서버 PC에서는 "최초 관리자 설정", 다른 PC에서는 안내
 *   - 그 밖 → 로그인 폼
 */
import type { Metadata } from "next";
import { LoginView } from "@/components/auth/login-view";

export const metadata: Metadata = { title: "로그인 – 로컬 AI Agent" };

export default function LoginPage() {
  return <LoginView />;
}
