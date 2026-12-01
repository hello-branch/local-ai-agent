"use client";

/**
 * AdminUsers – 사용자 관리 (설계서 §6.1) – [Phase 3]
 * =============================================================================
 *   - 목록: 이름·역할·상태·일일 한도·오늘 사용량·마지막 로그인
 *   - 행 작업: 역할 전환, 사용/중지, 한도 변경, 비밀번호 재설정, 삭제
 *   - 새 사용자 만들기 (React Hook Form + Zod: createUserSchema)
 * 마지막 활성 관리자 보호·자기 삭제 금지는 서버가 검사하고 오류 메시지를 보여 준다.
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { KeyRound, Trash2, UserPlus } from "lucide-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { useCurrentUser } from "@/components/auth/current-user";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label, Select } from "@/components/ui/form-controls";
import { formatNumber } from "@/lib/utils";
import { mutate, useApiData } from "@/lib/use-api";
import { createUserSchema, type UserInfo } from "@/shared/schemas/auth";
import { DataTable, ErrorBox } from "./admin-shell";

type UserRow = UserInfo & { usageToday: { used: number; quota: number } };

function CreateUserForm({ onCreated }: { onCreated: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const form = useForm<z.input<typeof createUserSchema>, unknown, z.output<typeof createUserSchema>>({
    resolver: zodResolver(createUserSchema),
    defaultValues: { username: "", displayName: "", password: "", role: "user", dailyTokenQuota: null },
  });
  const { errors, isSubmitting } = form.formState;
  const onSubmit = async (values: z.output<typeof createUserSchema>) => {
    const message = await mutate("/api/admin/users", "POST", values);
    if (message) setError(message);
    else {
      form.reset();
      setError(null);
      onCreated();
    }
  };
  const field = (name: "username" | "displayName" | "password", label: string, type = "text") => (
    <div className="space-y-1">
      <Label htmlFor={`new-${name}`}>{label}</Label>
      <Input id={`new-${name}`} type={type} className="h-8" autoComplete="off" aria-invalid={Boolean(errors[name])} {...form.register(name)} />
      <p className="text-[11px] text-destructive">{errors[name]?.message ?? " "}</p>
    </div>
  );
  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-2" noValidate>
      <div className="grid gap-x-3 sm:grid-cols-2 lg:grid-cols-4">
        {field("username", "사용자 이름 (영문 소문자)")}
        {field("displayName", "표시 이름")}
        {field("password", "초기 비밀번호 (8자 이상)", "password")}
        <div className="space-y-1">
          <Label htmlFor="new-role">역할</Label>
          <Select id="new-role" className="h-8" {...form.register("role")}>
            <option value="user">사용자</option>
            <option value="admin">관리자</option>
          </Select>
        </div>
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button type="submit" size="sm" disabled={isSubmitting}>
        <UserPlus aria-hidden />
        사용자 만들기
      </Button>
    </form>
  );
}

export function AdminUsers() {
  const { user: me, mode } = useCurrentUser();
  const { data, error, reload } = useApiData<UserRow[]>("/api/admin/users");
  const [message, setMessage] = useState<string | null>(null);
  const [resetting, setResetting] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState("");

  const update = async (id: string, body: Record<string, unknown>) => {
    setMessage(await mutate(`/api/admin/users/${id}`, "PATCH", body));
    await reload();
  };
  const remove = async (id: string) => {
    setMessage(await mutate(`/api/admin/users/${id}`, "DELETE"));
    await reload();
  };

  return (
    <div className="space-y-4">
      {mode === "single" && (
        <p className="rounded-md border bg-muted/50 px-3 py-2 text-sm text-muted-foreground">
          현재 단일 사용자 모드입니다. 사용자 계정은 다중 사용자 모드(config의 mode: &quot;multi&quot;)에서 로그인에 쓰입니다.
        </p>
      )}
      <ErrorBox message={error ?? message} />
      <DataTable head={["사용자", "역할", "상태", "일일 한도", "오늘 사용", "마지막 로그인", "작업"]}>
        {(data ?? []).map((u) => (
          <tr key={u.id}>
            <td className="px-3 py-2">
              <div className="font-medium">{u.displayName}</div>
              <div className="font-mono text-xs text-muted-foreground">{u.username}</div>
            </td>
            <td className="px-3 py-2">
              <Select
                aria-label={`${u.username} 역할`}
                className="h-8 w-auto text-xs"
                value={u.role}
                disabled={u.id === me.id}
                onChange={(e) => void update(u.id, { role: e.target.value })}
              >
                <option value="user">사용자</option>
                <option value="admin">관리자</option>
              </Select>
            </td>
            <td className="px-3 py-2 space-x-1">
              {u.disabled ? <Badge variant="destructive">중지</Badge> : <Badge variant="success">사용</Badge>}
              {!u.hasPassword && <Badge variant="warning">비밀번호 없음</Badge>}
              {u.lockedUntil && new Date(u.lockedUntil) > new Date() && <Badge variant="warning">잠김</Badge>}
            </td>
            <td className="px-3 py-2">
              <Input
                aria-label={`${u.username} 일일 한도`}
                type="number"
                min={0}
                className="h-8 w-28 text-xs"
                placeholder="기본값"
                defaultValue={u.dailyTokenQuota ?? ""}
                onBlur={(e) => {
                  const value = e.target.value === "" ? null : Number(e.target.value);
                  if (value !== u.dailyTokenQuota) void update(u.id, { dailyTokenQuota: value });
                }}
              />
            </td>
            <td className="px-3 py-2 text-xs">
              {formatNumber(u.usageToday.used)}
              {u.usageToday.quota > 0 && <span className="text-muted-foreground"> / {formatNumber(u.usageToday.quota)}</span>}
            </td>
            <td className="px-3 py-2 text-xs text-muted-foreground">{u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString("ko-KR") : "-"}</td>
            <td className="px-3 py-2">
              <div className="flex flex-wrap items-center gap-1">
                <Button size="sm" variant="ghost" disabled={u.id === me.id} onClick={() => void update(u.id, { disabled: !u.disabled })}>
                  {u.disabled ? "사용" : "중지"}
                </Button>
                {resetting === u.id ? (
                  <>
                    <Input
                      aria-label="새 비밀번호"
                      type="password"
                      className="h-8 w-36 text-xs"
                      placeholder="새 비밀번호(8자+)"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                    />
                    <Button
                      size="sm"
                      onClick={() => {
                        void update(u.id, { password: newPassword }).then(() => {
                          setResetting(null);
                          setNewPassword("");
                        });
                      }}
                    >
                      저장
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="ghost" onClick={() => setResetting(u.id)} title="비밀번호 재설정">
                    <KeyRound aria-hidden />
                  </Button>
                )}
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-8 text-destructive"
                  disabled={u.id === me.id}
                  aria-label={`${u.username} 삭제`}
                  title="삭제 (개인 컬렉션도 함께 삭제)"
                  onClick={() => void remove(u.id)}
                >
                  <Trash2 aria-hidden />
                </Button>
              </div>
            </td>
          </tr>
        ))}
      </DataTable>
      <Card>
        <CardHeader>
          <CardTitle>새 사용자</CardTitle>
        </CardHeader>
        <CardContent>
          <CreateUserForm onCreated={() => void reload()} />
        </CardContent>
      </Card>
    </div>
  );
}
