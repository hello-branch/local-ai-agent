"use client";

/**
 * AccountView – 내 계정 (비밀번호 변경·오늘 사용량·내 실행 기록) – [Phase 3]
 * =============================================================================
 * - 비밀번호 변경은 다중 사용자 모드에서만 보인다(단일 모드는 로그인이 없음).
 *   변경하면 다른 기기의 로그인이 모두 끊긴다.
 * - 오늘 토큰 사용량과 한도
 * - 내 감사 로그·실행 기록 (본인 것만)
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { AuditView } from "@/components/admin/audit-view";
import { useCurrentUser } from "@/components/auth/current-user";
import { RuntimeBar } from "@/components/runtime/runtime-bar";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/form-controls";
import { formatNumber } from "@/lib/utils";
import { mutate, useApiData } from "@/lib/use-api";
import { changePasswordSchema } from "@/shared/schemas/auth";
import type { ConfigSummary } from "@/shared/types/config-summary";

function PasswordForm() {
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const form = useForm<z.input<typeof changePasswordSchema>, unknown, z.output<typeof changePasswordSchema>>({
    resolver: zodResolver(changePasswordSchema),
    defaultValues: { currentPassword: "", newPassword: "", newPasswordConfirm: "" },
  });
  const { errors, isSubmitting } = form.formState;
  const onSubmit = async (values: z.output<typeof changePasswordSchema>) => {
    const error = await mutate("/api/auth/password", "POST", values);
    setMessage(error ? { ok: false, text: error } : { ok: true, text: "비밀번호를 바꿨습니다. 다른 기기의 로그인은 끊겼습니다." });
    if (!error) form.reset();
  };
  const field = (name: keyof z.input<typeof changePasswordSchema>, label: string, autoComplete: string) => (
    <div className="space-y-1">
      <Label htmlFor={`pw-${name}`}>{label}</Label>
      <Input id={`pw-${name}`} type="password" autoComplete={autoComplete} aria-invalid={Boolean(errors[name])} {...form.register(name)} />
      <p className="text-[11px] text-destructive">{errors[name]?.message ?? " "}</p>
    </div>
  );
  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-2" noValidate>
      <div className="grid gap-x-3 sm:grid-cols-3">
        {field("currentPassword", "현재 비밀번호", "current-password")}
        {field("newPassword", "새 비밀번호 (8자 이상)", "new-password")}
        {field("newPasswordConfirm", "새 비밀번호 확인", "new-password")}
      </div>
      {message && <p className={message.ok ? "text-sm text-success" : "text-sm text-destructive"}>{message.text}</p>}
      <Button type="submit" size="sm" disabled={isSubmitting}>
        비밀번호 변경
      </Button>
    </form>
  );
}

export function AccountView() {
  const { user, mode } = useCurrentUser();
  const { data } = useApiData<ConfigSummary>("/api/config");
  const usage = data?.usageToday;

  return (
    <div className="flex min-h-dvh flex-col">
      <RuntimeBar />
      <main className="mx-auto w-full max-w-6xl flex-1 space-y-4 p-4">
        <div>
          <h1 className="text-lg font-semibold">내 계정</h1>
          <p className="text-sm text-muted-foreground">
            {user.displayName} ({user.username}) · {user.role === "admin" ? "관리자" : "사용자"}
          </p>
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          <Card>
            <CardHeader>
              <CardTitle>오늘 사용량</CardTitle>
              <CardDescription>웹 Agent + IDE 게이트웨이 토큰 합계</CardDescription>
            </CardHeader>
            <CardContent className="text-sm">
              {usage ? (
                <p>
                  <span className="text-2xl font-semibold">{formatNumber(usage.used)}</span> 토큰
                  {usage.quota > 0 ? <span className="text-muted-foreground"> / 한도 {formatNumber(usage.quota)}</span> : <span className="text-muted-foreground"> (한도 없음)</span>}
                </p>
              ) : (
                <p className="text-muted-foreground">불러오는 중…</p>
              )}
              {data && <p className="mt-1 text-xs text-muted-foreground">작업 폴더: {data.workspaceDir}</p>}
            </CardContent>
          </Card>
          {mode === "multi" && (
            <Card className="md:col-span-2">
              <CardHeader>
                <CardTitle>비밀번호 변경</CardTitle>
              </CardHeader>
              <CardContent>
                <PasswordForm />
              </CardContent>
            </Card>
          )}
        </div>
        <AuditView admin={false} />
      </main>
    </div>
  );
}
