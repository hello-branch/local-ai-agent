/**
 * 모델 관리 (/admin/models) – [Phase 3]
 */
import type { Metadata } from "next";
import { AdminModels } from "@/components/admin/admin-models";

export const metadata: Metadata = { title: "모델 관리 – 로컬 AI Agent" };

export default function AdminModelsPage() {
  return <AdminModels />;
}
