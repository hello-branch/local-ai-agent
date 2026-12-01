"use client";

/**
 * UserMenu – 상단 오른쪽 사용자 표시·계정·로그아웃 – [Phase 3]
 * =============================================================================
 * - 이름과 역할(관리자/사용자)을 보여 준다.
 * - [내 계정]: 비밀번호 변경·내 사용량·실행 기록
 * - [로그아웃]: 다중 사용자 모드에서만 (단일 모드는 로그인이 없음)
 */
import { CircleUser, LogOut } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useCurrentUser } from "@/components/auth/current-user";
import { fetchApi } from "@/lib/api-client";

export function UserMenu() {
  const { user, mode } = useCurrentUser();
  const [busy, setBusy] = useState(false);

  const logout = async () => {
    setBusy(true);
    try {
      await fetchApi("/api/auth/logout", { method: "POST" });
    } finally {
      window.location.href = "/login";
    }
  };

  return (
    <div className="flex items-center gap-1.5 text-sm">
      <Link href="/account" className="flex items-center gap-1.5 rounded-md px-2 py-1 hover:bg-muted" title="내 계정">
        <CircleUser className="size-4 text-muted-foreground" aria-hidden />
        <span className="max-w-[8rem] truncate">{user.displayName}</span>
        {user.role === "admin" && <Badge variant="secondary">관리자</Badge>}
      </Link>
      {mode === "multi" && (
        <Button size="icon" variant="ghost" className="size-8" onClick={() => void logout()} disabled={busy} aria-label="로그아웃" title="로그아웃">
          <LogOut aria-hidden />
        </Button>
      )}
    </div>
  );
}
