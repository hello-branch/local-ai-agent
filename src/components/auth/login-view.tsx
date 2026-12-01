"use client";

/**
 * LoginView – 로그인·최초 관리자 설정 화면 – [Phase 3]
 * =============================================================================
 * React Hook Form + Zod (서버와 같은 loginSchema / setupSchema)
 * 성공하면 서버가 세션 쿠키를 설정하므로 채팅 화면으로 이동한다.
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { LoaderCircle, Server } from "lucide-react";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/form-controls";
import { ApiClientError, fetchApi } from "@/lib/api-client";
import { loginSchema, setupSchema, type AuthUser } from "@/shared/schemas/auth";

interface AuthState {
  mode: "single" | "multi";
  user: AuthUser | null;
  needsSetup: boolean;
  isLocal: boolean;
}

/** 오류 메시지 표시 */
function FormError({ message }: { message: string | null }) {
  return message ? <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{message}</p> : null;
}

/** 필드 + 라벨 + 오류 */
function Field({ id, label, error, ...props }: { id: string; label: string; error?: string } & React.ComponentProps<typeof Input>) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} aria-invalid={Boolean(error)} {...props} />
      {error && <p className="text-[11px] text-destructive">{error}</p>}
    </div>
  );
}

function LoginForm() {
  const [error, setError] = useState<string | null>(null);
  const form = useForm<z.input<typeof loginSchema>, unknown, z.output<typeof loginSchema>>({
    resolver: zodResolver(loginSchema),
    defaultValues: { username: "", password: "" },
  });
  const onSubmit = async (values: z.output<typeof loginSchema>) => {
    try {
      await fetchApi("/api/auth/login", { method: "POST", body: JSON.stringify(values) });
      window.location.href = "/";
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : String(e));
    }
  };
  const { errors, isSubmitting } = form.formState;
  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-3" noValidate>
      <Field id="username" label="사용자 이름" autoComplete="username" autoFocus error={errors.username?.message} {...form.register("username")} />
      <Field id="password" label="비밀번호" type="password" autoComplete="current-password" error={errors.password?.message} {...form.register("password")} />
      <FormError message={error} />
      <Button type="submit" className="w-full" disabled={isSubmitting}>
        {isSubmitting && <LoaderCircle className="animate-spin" aria-hidden />}
        로그인
      </Button>
    </form>
  );
}

function SetupForm() {
  const [error, setError] = useState<string | null>(null);
  const form = useForm<z.input<typeof setupSchema>, unknown, z.output<typeof setupSchema>>({
    resolver: zodResolver(setupSchema),
    defaultValues: { displayName: "관리자", password: "", passwordConfirm: "" },
  });
  const onSubmit = async (values: z.output<typeof setupSchema>) => {
    try {
      await fetchApi("/api/auth/setup", { method: "POST", body: JSON.stringify(values) });
      window.location.href = "/admin/users";
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : String(e));
    }
  };
  const { errors, isSubmitting } = form.formState;
  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-3" noValidate>
      <p className="text-sm text-muted-foreground">
        관리자 계정 이름은 <code className="rounded bg-muted px-1">admin</code>입니다. 비밀번호를 정한 뒤 사용자 관리에서 다른 사용자를 추가하세요.
      </p>
      <Field id="displayName" label="표시 이름" error={errors.displayName?.message} {...form.register("displayName")} />
      <Field id="new-password" label="비밀번호 (8자 이상)" type="password" autoComplete="new-password" error={errors.password?.message} {...form.register("password")} />
      <Field id="confirm" label="비밀번호 확인" type="password" autoComplete="new-password" error={errors.passwordConfirm?.message} {...form.register("passwordConfirm")} />
      <FormError message={error} />
      <Button type="submit" className="w-full" disabled={isSubmitting}>
        {isSubmitting && <LoaderCircle className="animate-spin" aria-hidden />}
        관리자 비밀번호 설정
      </Button>
    </form>
  );
}

export function LoginView() {
  const [state, setState] = useState<AuthState | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchApi<AuthState>("/api/auth/me")
      .then((result) => {
        // 이미 로그인했거나 단일 사용자 모드면 로그인할 필요가 없다.
        if (result.user && (result.mode === "single" || !result.needsSetup)) window.location.href = "/";
        else setState(result);
      })
      .catch((e: unknown) => setError(e instanceof ApiClientError ? e.message : String(e)));
  }, []);

  const showSetup = state?.mode === "multi" && state.needsSetup;

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-1 flex items-center gap-2 text-primary">
            <Server className="size-5" aria-hidden />
            <span className="font-semibold text-foreground">로컬 AI Agent</span>
          </div>
          <CardTitle>{showSetup ? "최초 관리자 설정" : "로그인"}</CardTitle>
          <CardDescription>
            {showSetup ? "다중 사용자 모드를 쓰려면 관리자 비밀번호를 먼저 정해야 합니다." : "사내 계정으로 로그인하세요."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {error && <FormError message={error} />}
          {!state && !error && <LoaderCircle className="mx-auto size-6 animate-spin text-primary" aria-label="확인 중" />}
          {state && showSetup && state.isLocal && <SetupForm />}
          {state && showSetup && !state.isLocal && (
            <p className="text-sm text-muted-foreground">
              아직 관리자 설정이 끝나지 않았습니다. 서버 PC에서 <code className="rounded bg-muted px-1">http://127.0.0.1:3000/login</code>으로 접속해 관리자 비밀번호를 설정해야 합니다.
            </p>
          )}
          {state && !showSetup && <LoginForm />}
        </CardContent>
      </Card>
    </main>
  );
}
