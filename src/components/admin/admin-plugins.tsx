"use client";

/**
 * AdminPlugins – 플러그인 Tool 관리 (설계서 §14) – [Phase 4]
 * =============================================================================
 *   - [다시 검색]: plugins/ 폴더를 다시 읽는다(형식 검사·무결성 해시).
 *   - 플러그인마다 Tool 목록(실행 대상·위험도·업무 모드)을 보여 주고 [사용]/[중지]
 *   - "변경됨": 승인 후 파일이 바뀐 상태 → 내용을 확인하고 [다시 승인]해야 쓰인다.
 *   작성 방법은 plugins/README.md 참고
 */
import { Puzzle, RefreshCw, ShieldAlert } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { mutate, useApiData } from "@/lib/use-api";
import type { PluginInfo, PluginStatus } from "@/shared/schemas/admin";
import { ErrorBox } from "./admin-shell";

interface PluginsResponse {
  enabled: boolean;
  dir: string;
  allowedHosts: string[];
  plugins: PluginInfo[];
}

const STATUS_BADGE: Record<PluginStatus, { label: string; variant: "success" | "secondary" | "warning" | "destructive" }> = {
  enabled: { label: "사용 중", variant: "success" },
  disabled: { label: "사용 안 함", variant: "secondary" },
  changed: { label: "변경됨 – 재승인 필요", variant: "warning" },
  error: { label: "오류", variant: "destructive" },
};

const RISK_LABEL: Record<string, string> = { safe: "안전(바로 실행)", moderate: "주의(매번 승인)", dangerous: "위험(매번 승인)" };

export function AdminPlugins() {
  const { data, error, reload } = useApiData<PluginsResponse>("/api/admin/plugins");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const act = async (key: string, url: string, method: "POST" | "PUT", body?: unknown) => {
    setBusy(key);
    setMessage(await mutate(url, method, body));
    await reload();
    setBusy(null);
  };

  if (!data) return <ErrorBox message={error} />;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-semibold">플러그인</h1>
          <p className="text-sm text-muted-foreground">
            폴더: <code className="break-all">{data.dir}</code> · http 허용 호스트: {data.allowedHosts.length > 0 ? data.allowedHosts.join(", ") : "없음"}
          </p>
        </div>
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void act("scan", "/api/admin/plugins", "POST")}>
          <RefreshCw aria-hidden />
          다시 검색
        </Button>
      </div>
      <ErrorBox message={error ?? message} />
      {!data.enabled && (
        <div className="rounded-md border border-warning bg-warning/10 px-3 py-2 text-sm">플러그인 기능이 꺼져 있습니다(설정 plugins.enabled=false).</div>
      )}
      {data.plugins.length === 0 && (
        <p className="py-8 text-center text-sm text-muted-foreground">플러그인이 없습니다. plugins/README.md를 참고해 폴더를 만든 뒤 [다시 검색]을 누르세요.</p>
      )}

      {data.plugins.map((plugin) => {
        const status = STATUS_BADGE[plugin.status];
        const risky = plugin.tools.some((t) => t.riskLevel !== "safe");
        return (
          <Card key={plugin.id}>
            <CardHeader>
              <CardTitle className="flex flex-wrap items-center gap-2">
                <Puzzle className="size-4" aria-hidden />
                {plugin.name}
                <span className="text-xs font-normal text-muted-foreground">
                  {plugin.id} · v{plugin.version}
                  {plugin.author ? ` · ${plugin.author}` : ""}
                </span>
                <Badge variant={status.variant}>{status.label}</Badge>
              </CardTitle>
              {plugin.description && <CardDescription>{plugin.description}</CardDescription>}
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              {plugin.error && <p className="text-destructive">{plugin.error}</p>}
              <ul className="space-y-2">
                {plugin.tools.map((tool) => (
                  <li key={tool.name} className="rounded-md border p-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="font-semibold">{tool.name}</code>
                      <Badge variant="outline">{tool.type}</Badge>
                      <Badge variant={tool.riskLevel === "safe" ? "success" : "warning"}>{RISK_LABEL[tool.riskLevel]}</Badge>
                      <span className="text-xs text-muted-foreground">모드: {tool.modes.join(", ")}</span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">{tool.description}</p>
                    <p className="mt-1 font-mono text-xs break-all">실행 대상: {tool.target}</p>
                  </li>
                ))}
              </ul>
              {risky && (
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <ShieldAlert className="size-3.5" aria-hidden />
                  주의 이상 Tool은 웹 채팅에서 매번 승인을 받고, IDE·MCP 경로에서는 보이지 않습니다.
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {plugin.status === "enabled" ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => void act(plugin.id, `/api/admin/plugins/${plugin.id}`, "PUT", { enabled: false })}
                  >
                    사용 중지
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    disabled={busy !== null || plugin.status === "error"}
                    onClick={() => void act(plugin.id, `/api/admin/plugins/${plugin.id}`, "PUT", { enabled: true })}
                  >
                    {plugin.status === "changed" ? "내용 확인 후 다시 승인" : "사용 (승인)"}
                  </Button>
                )}
                {plugin.hash && (
                  <span className="font-mono text-[11px] text-muted-foreground" title={plugin.hash}>
                    해시 {plugin.hash.slice(0, 16)}…{plugin.approvedAt ? ` · 승인 ${new Date(plugin.approvedAt).toLocaleString("ko-KR")}` : ""}
                  </span>
                )}
              </div>
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}
