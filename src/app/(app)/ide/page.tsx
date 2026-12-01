/**
 * IDE 연동 (/ide) – API 키 발급·설정 예시 – [Phase 3]
 */
import type { Metadata } from "next";
import { IdeView } from "@/components/ide/ide-view";

export const metadata: Metadata = { title: "IDE 연동 – 로컬 AI Agent" };

export default function IdePage() {
  return <IdeView />;
}
