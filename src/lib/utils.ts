/**
 * 클라이언트 공용 유틸리티
 * =============================================================================
 * cn(): shadcn/ui 표준 도우미. 조건부 클래스(clsx)를 합치고,
 *       충돌하는 Tailwind 클래스(예: "p-2 p-4")는 뒤의 것만 남긴다(tailwind-merge).
 */
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/** 밀리초를 "1분 23초" / "4.2초" 형식으로 */
export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(1)}초`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}분 ${Math.round(seconds % 60)}초`;
}

/** 바이트를 "4.9 GB" 형식으로 */
export function formatBytes(bytes: number): string {
  const GB = 1024 ** 3;
  const MB = 1024 ** 2;
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

/** 숫자를 천 단위 쉼표로 */
export function formatNumber(value: number): string {
  return value.toLocaleString("ko-KR");
}
