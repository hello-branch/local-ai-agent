"use client";

/**
 * AdminSettings – 관리자 정책 설정 (설계서 §9.1 설정 계층 3단계) – [Phase 3]
 * =============================================================================
 * 설정 파일(config/agent.config.jsonc)을 직접 고치지 않고 화면에서 바꾸는 값.
 *   - 실행 상한(정책 최대치): 비워 두면 설정 파일 값(입력란 회색 안내)을 쓴다.
 *   - 잠금: 체크한 항목은 사용자가 개인 설정·요청으로 바꿀 수 없다(항상 정책 값).
 *   - 쉘 Tool 사용 여부, IDE 분당 요청 수, 사용자 일일 토큰 한도 기본값
 * React Hook Form + Zod (서버와 같은 adminPolicySchema). 저장하면 즉시 모든 요청에 반영된다.
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { Lock } from "lucide-react";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label, Select } from "@/components/ui/form-controls";
import { mutate, useApiData } from "@/lib/use-api";
import { adminPolicySchema, LIMIT_KEYS, type AdminPolicy, type LimitKey } from "@/shared/schemas/admin";
import { ErrorBox } from "./admin-shell";

type FormInput = z.input<typeof adminPolicySchema>;
type LimitField = keyof NonNullable<AdminPolicy["limits"]>;

interface PolicyResponse {
  policy: AdminPolicy;
  fileConfig: {
    limits: Record<string, number | boolean>;
    shellMode: string;
    gatewayMaxRequestsPerMinute: number;
    defaultDailyTokenQuota: number;
  };
}

const LIMIT_FIELDS: { key: LimitField; label: string; step?: string }[] = [
  { key: "maxIterations", label: "최대 반복 횟수" },
  { key: "maxToolCallsPerIteration", label: "응답당 Tool 호출 수" },
  { key: "maxTotalToolCalls", label: "최대 Tool 호출 수" },
  { key: "maxTokensPerResponse", label: "응답당 최대 토큰" },
  { key: "maxGeneratedTokens", label: "최대 생성 토큰" },
  { key: "maxTotalTokens", label: "최대 누적 토큰" },
  { key: "maxWallTimeSec", label: "최대 실행 시간(초)" },
  { key: "temperature", label: "Temperature", step: "0.1" },
];

/** 빈 입력은 "설정하지 않음"(undefined), 그 밖에는 숫자 */
const numberOrUndefined = (value: unknown) => (value === "" || value === null || value === undefined ? undefined : Number(value));

export function AdminSettings() {
  const { data, error, reload } = useApiData<PolicyResponse>("/api/admin/policy");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const form = useForm<FormInput, unknown, AdminPolicy>({ resolver: zodResolver(adminPolicySchema) });

  // 불러온 정책으로 폼 초기화
  useEffect(() => {
    if (data) form.reset(data.policy);
  }, [data, form]);

  const onSubmit = async (policy: AdminPolicy) => {
    // 모델 지정 값은 모델 관리 화면에서 바꾸므로 기존 값을 유지한다.
    const body = {
      ...policy,
      fastModelId: data?.policy.fastModelId,
      qualityModelId: data?.policy.qualityModelId,
      embeddingModelId: data?.policy.embeddingModelId,
    };
    const result = await mutate("/api/admin/policy", "PUT", body);
    setMessage(result ? { ok: false, text: result } : { ok: true, text: "저장했습니다. 다음 요청부터 반영됩니다." });
    if (!result) await reload();
  };

  if (!data) return <ErrorBox message={error} />;
  const { errors, isSubmitting } = form.formState;

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
      <Card>
        <CardHeader>
          <CardTitle>실행 상한 (정책 최대치)</CardTitle>
          <CardDescription>비워 두면 설정 파일 값을 씁니다. 자물쇠를 체크하면 사용자가 이 값을 바꿀 수 없습니다.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
          {LIMIT_FIELDS.map(({ key, label, step }) => {
            const lockable = (LIMIT_KEYS as readonly string[]).includes(key);
            return (
              <div key={key} className="space-y-1">
                <div className="flex items-center justify-between">
                  <Label htmlFor={`policy-${key}`}>{label}</Label>
                  {lockable && (
                    <label className="flex items-center gap-1 text-[11px] text-muted-foreground" title="사용자 변경 금지">
                      <input type="checkbox" value={key as LimitKey} {...form.register("locked")} />
                      <Lock className="size-3" aria-hidden />
                      잠금
                    </label>
                  )}
                </div>
                <Input
                  id={`policy-${key}`}
                  type="number"
                  step={step ?? "1"}
                  className="h-8"
                  placeholder={`설정 파일: ${String(data.fileConfig.limits[key] ?? "-")}`}
                  {...form.register(`limits.${key}`, { setValueAs: numberOrUndefined })}
                />
                <p className="text-[11px] text-destructive">{errors.limits?.[key]?.message ?? " "}</p>
              </div>
            );
          })}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>기능·사용량</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-x-4 gap-y-3 sm:grid-cols-3">
          <div className="space-y-1">
            <Label htmlFor="policy-shell">쉘 Tool (run_shell)</Label>
            <Select id="policy-shell" className="h-8" {...form.register("shellMode", { setValueAs: (v) => (v === "" ? undefined : v) })}>
              <option value="">설정 파일 값 ({data.fileConfig.shellMode === "enabled" ? "사용" : "사용 안 함"})</option>
              <option value="enabled">사용 (규칙·승인에 따라)</option>
              <option value="disabled">사용 안 함</option>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="policy-rpm">IDE 분당 요청 수 (키별)</Label>
            <Input
              id="policy-rpm"
              type="number"
              className="h-8"
              placeholder={`설정 파일: ${data.fileConfig.gatewayMaxRequestsPerMinute}`}
              {...form.register("gatewayMaxRequestsPerMinute", { setValueAs: numberOrUndefined })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="policy-quota">일일 토큰 한도 기본값 (0=무제한)</Label>
            <Input
              id="policy-quota"
              type="number"
              className="h-8"
              placeholder={`설정 파일: ${data.fileConfig.defaultDailyTokenQuota}`}
              {...form.register("defaultDailyTokenQuota", { setValueAs: numberOrUndefined })}
            />
          </div>
        </CardContent>
      </Card>

      {message && (
        <p className={message.ok ? "rounded-md bg-success/10 px-3 py-2 text-sm text-success" : "rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"}>
          {message.text}
        </p>
      )}
      <Button type="submit" disabled={isSubmitting}>
        정책 저장
      </Button>
    </form>
  );
}
