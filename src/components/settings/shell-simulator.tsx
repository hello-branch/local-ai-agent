"use client";

/**
 * ShellSimulator – 쉘 정책 판정 시뮬레이터 (설계서 §9.4)
 * =============================================================================
 * 명령을 실제로 실행하지 않고 현재 정책에서 어떻게 판정되는지(자동/승인/거부와 근거 규칙)를 보여 준다.
 * 관리자가 config/agent.config.jsonc의 shell 규칙을 고친 뒤 의도대로 동작하는지 확인하는 용도다.
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/form-controls";
import { ApiClientError, fetchApi } from "@/lib/api-client";
import { shellSimulateSchema, type ShellDecision } from "@/shared/schemas/shell";

type FormInput = z.input<typeof shellSimulateSchema>;
type FormOutput = z.output<typeof shellSimulateSchema>;
type SimulateResult = ShellDecision & { mode: "disabled" | "enabled" };

const ACTION_VIEW = {
  auto: { label: "자동 실행", variant: "success" as const },
  ask: { label: "승인 후 실행", variant: "warning" as const },
  deny: { label: "거부", variant: "destructive" as const },
};

export function ShellSimulator() {
  const [result, setResult] = useState<SimulateResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const form = useForm<FormInput, unknown, FormOutput>({
    resolver: zodResolver(shellSimulateSchema),
    defaultValues: { command: "git status", cwd: "." },
  });

  const onSubmit = async (values: FormOutput) => {
    try {
      setResult(await fetchApi<SimulateResult>("/api/shell/simulate", { method: "POST", body: JSON.stringify(values) }));
      setError(null);
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : String(e));
    }
  };

  return (
    <div className="space-y-2">
      <form onSubmit={form.handleSubmit(onSubmit)} className="flex gap-2" noValidate>
        <Input className="h-8 font-mono text-xs" aria-label="판정할 명령" {...form.register("command")} />
        <Button type="submit" size="sm" disabled={form.formState.isSubmitting}>
          판정
        </Button>
      </form>
      {form.formState.errors.command && <p className="text-[11px] text-destructive">{form.formState.errors.command.message}</p>}
      {error && <p className="text-[11px] text-destructive">{error}</p>}
      {result && (
        <div className="space-y-1 rounded-md bg-muted/50 p-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={ACTION_VIEW[result.action].variant}>{ACTION_VIEW[result.action].label}</Badge>
            {result.ruleId && <Badge variant="outline">{result.ruleId}</Badge>}
            {result.mode === "disabled" && <Badge variant="secondary">쉘 꺼짐</Badge>}
          </div>
          <p>{result.reason}</p>
          {result.argv.length > 0 && <p className="font-mono text-muted-foreground">실행 파일·인자: {JSON.stringify(result.argv)}</p>}
        </div>
      )}
    </div>
  );
}
