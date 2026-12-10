/**
 * 접속 허용 PC (/admin/network) – 이 PC 자동 허용 + 다른 PC 등록
 */
import type { Metadata } from "next";
import { AdminNetwork } from "@/components/admin/admin-network";

export const metadata: Metadata = { title: "접속 허용 – 로컬 AI Agent" };

export default function AdminNetworkPage() {
  return <AdminNetwork />;
}
