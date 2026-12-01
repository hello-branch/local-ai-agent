"use client";

/**
 * IdeView – IDE 연동: API 키 발급과 설정 예시 (설계서 §11.5) – [Phase 3]
 * =============================================================================
 *   ① API 키 발급: 이름·권한 범위·만료일 → 원문 키를 한 번만 보여 준다(복사해 IDE에 입력).
 *   ② 내 키 목록: 앞자리·권한·만료·마지막 사용(시각·IP), [폐기]
 *   ③ 설정 예시: 이 서버 주소와 (방금 만든) 키가 채워진 Continue 설정(config.yaml)
 *      [Phase 4] 코드 자동완성이 켜져 있으면 autocomplete 역할 모델(local/completion)도 넣는다.
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { Copy, KeyRound, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { DataTable, ErrorBox } from "@/components/admin/admin-shell";
import { RuntimeBar } from "@/components/runtime/runtime-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/form-controls";
import { ApiClientError, fetchApi } from "@/lib/api-client";
import { mutate, useApiData } from "@/lib/use-api";
import { API_KEY_SCOPE_LABELS, apiKeyScopeSchema, createApiKeySchema, type ApiKeyInfo } from "@/shared/schemas/auth";
import type { ConfigSummary } from "@/shared/types/config-summary";

type FormInput = z.input<typeof createApiKeySchema>;
type FormOutput = z.output<typeof createApiKeySchema>;

/** Continue(VS Code·IntelliJ) 설정 예시 */
function continueConfig(origin: string, key: string, completion: boolean): string {
  // [Phase 4] 탭 자동완성 (FIM, /v1/completions) – 서버에서 켜져 있을 때만
  const autocomplete = completion
    ? [
        "  - name: 로컬 자동완성",
        "    provider: openai",
        "    model: local/completion",
        `    apiBase: ${origin}/v1`,
        `    apiKey: ${key}`,
        "    roles: [autocomplete]",
        "    useLegacyCompletionsEndpoint: true",
      ]
    : [];
  return [
    "# ~/.continue/config.yaml (Continue 확장 – VS Code / IntelliJ 공통)",
    "name: 사내 로컬 AI",
    "version: 1.0.0",
    "schema: v1",
    "models:",
    "  - name: 로컬 품질 모드",
    "    provider: openai",
    "    model: local/quality",
    `    apiBase: ${origin}/v1`,
    `    apiKey: ${key}`,
    "    roles: [chat, edit, apply]",
    "    capabilities: [tool_use]",
    "  - name: 사내 문서 Agent",
    "    provider: openai",
    "    model: agent/docs",
    `    apiBase: ${origin}/v1`,
    `    apiKey: ${key}`,
    "    roles: [chat]",
    ...autocomplete,
    "mcpServers:",
    "  - name: 사내 문서",
    "    type: streamable-http",
    `    url: ${origin}/mcp`,
    "    requestOptions:",
    "      headers:",
    `        Authorization: Bearer ${key}`,
  ].join("\n");
}

/** 클립보드 복사 (HTTP 환경은 navigator.clipboard가 없을 수 있어 대체 방법 사용) */
async function copyText(text: string): Promise<void> {
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement("textarea");
  area.value = text;
  document.body.appendChild(area);
  area.select();
  document.execCommand("copy");
  area.remove();
}

export function IdeView() {
  const keys = useApiData<ApiKeyInfo[]>("/api/api-keys");
  const summary = useApiData<ConfigSummary>("/api/config");
  const completionEnabled = summary.data?.completionEnabled ?? false;
  const [created, setCreated] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [origin, setOrigin] = useState("http://127.0.0.1:3000");
  useEffect(() => setOrigin(window.location.origin), []);

  const form = useForm<FormInput, unknown, FormOutput>({
    resolver: zodResolver(createApiKeySchema),
    defaultValues: { name: "", scopes: ["models:chat", "agent:docs", "agent:data", "mcp:read", "models:completion"], expiresInDays: 90 },
  });
  const { errors, isSubmitting } = form.formState;

  const onSubmit = async (values: FormOutput) => {
    try {
      const result = await fetchApi<{ key: string; info: ApiKeyInfo }>("/api/api-keys", { method: "POST", body: JSON.stringify(values) });
      setCreated(result.key);
      setError(null);
      form.reset({ ...values, name: "" });
      await keys.reload();
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : String(e));
    }
  };

  const copy = async (label: string, text: string) => {
    await copyText(text);
    setCopied(label);
    setTimeout(() => setCopied(null), 1_500);
  };

  const config = useMemo(() => continueConfig(origin, created ?? "lak_발급한_키", completionEnabled), [origin, created, completionEnabled]);

  return (
    <div className="flex min-h-dvh flex-col">
      <RuntimeBar />
      <main className="mx-auto w-full max-w-5xl flex-1 space-y-4 p-4">
        <div>
          <h1 className="text-lg font-semibold">IDE 연동</h1>
          <p className="text-sm text-muted-foreground">
            VS Code·IntelliJ의 Continue 등 확장에서 OpenAI 호환 주소 <code className="rounded bg-muted px-1">{origin}/v1</code>와 MCP 주소{" "}
            <code className="rounded bg-muted px-1">{origin}/mcp</code>로 연결합니다.
          </p>
        </div>
        <ErrorBox message={keys.error ?? error} />

        <Card>
          <CardHeader>
            <CardTitle>API 키 발급</CardTitle>
            <CardDescription>키는 발급할 때 한 번만 보입니다. 잃어버리면 폐기하고 새로 발급하세요.</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-3" noValidate>
              <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
                <div className="space-y-1">
                  <Label htmlFor="key-name">키 이름</Label>
                  <Input id="key-name" placeholder="예: 사무실 노트북 VS Code" aria-invalid={Boolean(errors.name)} {...form.register("name")} />
                  <p className="text-[11px] text-destructive">{errors.name?.message ?? " "}</p>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="key-days">만료(일)</Label>
                  <Input id="key-days" type="number" min={1} {...form.register("expiresInDays", { valueAsNumber: true })} />
                </div>
              </div>
              <fieldset className="space-y-1">
                <legend className="text-xs font-medium text-muted-foreground">권한 범위</legend>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                  {apiKeyScopeSchema.options.map((scope) => (
                    <label key={scope} className="flex items-center gap-1.5">
                      <input type="checkbox" value={scope} {...form.register("scopes")} />
                      {API_KEY_SCOPE_LABELS[scope]}
                    </label>
                  ))}
                </div>
                <p className="text-[11px] text-destructive">{errors.scopes?.message ?? " "}</p>
              </fieldset>
              <Button type="submit" size="sm" disabled={isSubmitting}>
                <KeyRound aria-hidden />
                발급
              </Button>
            </form>
            {created && (
              <div className="mt-3 space-y-1 rounded-md border border-warning bg-warning/10 p-3 text-sm">
                <p className="font-medium">새 API 키 (지금만 볼 수 있습니다)</p>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="min-w-0 flex-1 break-all rounded bg-card px-2 py-1 font-mono text-xs">{created}</code>
                  <Button size="sm" variant="outline" onClick={() => void copy("key", created)}>
                    <Copy aria-hidden />
                    {copied === "key" ? "복사됨" : "복사"}
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <DataTable head={["이름", "키", "권한", "만료", "마지막 사용", "상태", ""]}>
          {(keys.data ?? []).map((k) => {
            const expired = new Date(k.expiresAt) < new Date();
            return (
              <tr key={k.id}>
                <td className="px-3 py-2 font-medium">{k.name}</td>
                <td className="px-3 py-2 font-mono text-xs">{k.prefix}…</td>
                <td className="px-3 py-2">
                  <div className="flex flex-wrap gap-1">
                    {k.scopes.map((s) => (
                      <Badge key={s} variant="outline">
                        {s}
                      </Badge>
                    ))}
                  </div>
                </td>
                <td className="px-3 py-2 text-xs">{new Date(k.expiresAt).toLocaleDateString("ko-KR")}</td>
                <td className="px-3 py-2 text-xs text-muted-foreground">
                  {k.lastUsedAt ? `${new Date(k.lastUsedAt).toLocaleString("ko-KR")} · ${k.lastUsedIp ?? ""}` : "사용 안 함"}
                </td>
                <td className="px-3 py-2">
                  {k.revokedAt ? <Badge variant="destructive">폐기</Badge> : expired ? <Badge variant="warning">만료</Badge> : <Badge variant="success">사용 가능</Badge>}
                </td>
                <td className="px-3 py-2">
                  {!k.revokedAt && (
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-8 text-destructive"
                      aria-label={`${k.name} 폐기`}
                      onClick={() => void mutate(`/api/api-keys/${k.id}`, "DELETE").then((m) => (setError(m), keys.reload()))}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  )}
                </td>
              </tr>
            );
          })}
        </DataTable>

        <Card>
          <CardHeader>
            <CardTitle>Continue 설정 예시</CardTitle>
            <CardDescription>
              방금 발급한 키가 있으면 채워집니다. IntelliJ ProxyAI는 같은 주소와 키를 Custom OpenAI 공급자에 입력합니다.
              {completionEnabled
                ? " 탭 자동완성은 local/completion 모델(/v1/completions)을 씁니다."
                : " 코드 자동완성은 서버에서 꺼져 있습니다(관리자 설정 completion.enabled, T2 이상 권장)."}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <pre className="max-h-96 overflow-auto rounded bg-muted p-3 font-mono text-xs">{config}</pre>
            <Button size="sm" variant="outline" onClick={() => void copy("config", config)}>
              <Copy aria-hidden />
              {copied === "config" ? "복사됨" : "설정 복사"}
            </Button>
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
