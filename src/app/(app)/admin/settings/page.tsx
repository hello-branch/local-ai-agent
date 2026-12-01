/**
 * 정책 설정 (/admin/settings) – [Phase 3]
 */
import type { Metadata } from "next";
import { AdminSettings } from "@/components/admin/admin-settings";

export const metadata: Metadata = { title: "정책 설정 – 로컬 AI Agent" };

export default function AdminSettingsPage() {
  return <AdminSettings />;
}
