/**
 * 채팅 설정 (/admin/chat-settings) – 실행 제한·작업 폴더·쉘 정책 시뮬레이터
 */
import type { Metadata } from "next";
import { AdminChatSettings } from "@/components/admin/admin-chat-settings";

export const metadata: Metadata = { title: "채팅 설정 – 로컬 AI Agent" };

export default function AdminChatSettingsPage() {
  return <AdminChatSettings />;
}
