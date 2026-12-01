/**
 * 감사 로그·실행 기록 (/admin/audit) – [Phase 3]
 */
import type { Metadata } from "next";
import { AuditView } from "@/components/admin/audit-view";

export const metadata: Metadata = { title: "감사 로그 – 로컬 AI Agent" };

export default function AdminAuditPage() {
  return <AuditView admin />;
}
