/**
 * 플러그인 관리 (/admin/plugins) – [Phase 4]
 */
import type { Metadata } from "next";
import { AdminPlugins } from "@/components/admin/admin-plugins";

export const metadata: Metadata = { title: "플러그인 – 로컬 AI Agent" };

export default function AdminPluginsPage() {
  return <AdminPlugins />;
}
