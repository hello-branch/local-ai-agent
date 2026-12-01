/**
 * 관리자 대시보드 (/admin) – [Phase 3]
 */
import type { Metadata } from "next";
import { AdminDashboard } from "@/components/admin/admin-dashboard";

export const metadata: Metadata = { title: "관리 – 로컬 AI Agent" };

export default function AdminPage() {
  return <AdminDashboard />;
}
