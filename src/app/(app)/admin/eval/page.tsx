/**
 * 품질 평가 (/admin/eval) – [Phase 4]
 */
import type { Metadata } from "next";
import { AdminEval } from "@/components/admin/admin-eval";

export const metadata: Metadata = { title: "품질 평가 – 로컬 AI Agent" };

export default function AdminEvalPage() {
  return <AdminEval />;
}
