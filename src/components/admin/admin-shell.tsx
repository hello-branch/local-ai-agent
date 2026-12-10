"use client";

/**
 * AdminShell – 관리 화면 공통 틀 – [Phase 3]
 * =============================================================================
 * 상단 상태바 + 관리 메뉴(대시보드·모델·사용자·정책·채팅 설정·[Phase 4] 플러그인·품질 평가·감사 로그) + 본문
 * 좁은 화면에서는 메뉴가 가로로 스크롤된다(반응형).
 */
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { RuntimeBar } from "@/components/runtime/runtime-bar";
import { cn } from "@/lib/utils";

const MENU = [
  { href: "/admin", label: "대시보드" },
  { href: "/admin/models", label: "모델 관리" },
  { href: "/admin/users", label: "사용자" },
  { href: "/admin/settings", label: "정책 설정" },
  { href: "/admin/chat-settings", label: "채팅 설정" },
  { href: "/admin/network", label: "접속 허용" },
  { href: "/admin/plugins", label: "플러그인" },
  { href: "/admin/eval", label: "품질 평가" },
  { href: "/admin/audit", label: "감사 로그" },
];

export function AdminShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return (
    <div className="flex min-h-dvh flex-col">
      <RuntimeBar />
      <div className="border-b bg-card/50">
        <nav className="mx-auto flex max-w-7xl gap-1 overflow-x-auto px-4 py-1.5 text-sm" aria-label="관리 메뉴">
          {MENU.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className={cn(
                "shrink-0 rounded-md px-3 py-1.5 transition-colors hover:bg-muted",
                pathname === item.href && "bg-primary text-primary-foreground hover:bg-primary/90",
              )}
            >
              {item.label}
            </Link>
          ))}
        </nav>
      </div>
      <main className="mx-auto w-full max-w-7xl flex-1 space-y-4 p-4">{children}</main>
    </div>
  );
}

/** 관리 화면 공통: 오류 상자 */
export function ErrorBox({ message }: { message: string | null }) {
  return message ? (
    <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{message}</div>
  ) : null;
}

/** 관리 화면 공통: 표 (좁은 화면에서는 가로 스크롤) */
export function DataTable({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-lg border bg-card">
      <table className="w-full min-w-[640px] text-sm">
        <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
          <tr>
            {head.map((h) => (
              <th key={h} className="px-3 py-2 font-medium whitespace-nowrap">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y">{children}</tbody>
      </table>
    </div>
  );
}
