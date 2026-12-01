/**
 * 내 계정 (/account) – [Phase 3]
 */
import type { Metadata } from "next";
import { AccountView } from "@/components/account/account-view";

export const metadata: Metadata = { title: "내 계정 – 로컬 AI Agent" };

export default function AccountPage() {
  return <AccountView />;
}
