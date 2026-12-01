/**
 * 사용자 관리 (/admin/users) – [Phase 3]
 */
import type { Metadata } from "next";
import { AdminUsers } from "@/components/admin/admin-users";

export const metadata: Metadata = { title: "사용자 관리 – 로컬 AI Agent" };

export default function AdminUsersPage() {
  return <AdminUsers />;
}
