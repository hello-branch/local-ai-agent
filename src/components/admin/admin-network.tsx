"use client";

/**
 * AdminNetwork – 접속 허용 PC (/admin/network)
 * =============================================================================
 * - 이 PC(에이전트를 실행하는 컴퓨터): 네트워크 주소를 자동으로 허용한다. 표시만 한다.
 * - 다른 PC: 주소(IPv4·IPv4 대역·IPv6)와 이름을 등록·삭제한다. 저장하면 운영 서버가 몇 초 안에 반영한다.
 * - 설정 파일 network.allowedIps: 함께 적용되며 화면에서는 읽기 전용.
 * 다중 사용자 모드가 아니거나 개발 서버로 실행 중이면 다른 PC가 접속할 수 없다는 안내를 보여 준다.
 */
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/form-controls";
import { ApiClientError, fetchApi } from "@/lib/api-client";
import { useApiData } from "@/lib/use-api";
import { allowedClientSchema, type AllowedClient, type NetworkAccessInfo } from "@/shared/schemas/network";
import { DataTable, ErrorBox } from "./admin-shell";

export function AdminNetwork() {
  const { data, error, setData } = useApiData<NetworkAccessInfo>("/api/admin/network");
  const [address, setAddress] = useState("");
  const [label, setLabel] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  /** 목록 전체 저장 */
  const save = async (clients: AllowedClient[], success: string) => {
    setBusy(true);
    try {
      setData(await fetchApi<NetworkAccessInfo>("/api/admin/network", { method: "PUT", body: JSON.stringify(clients) }));
      setMessage({ ok: true, text: success });
      return true;
    } catch (e) {
      setMessage({ ok: false, text: e instanceof ApiClientError ? e.message : String(e) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    if (!data) return;
    const parsed = allowedClientSchema.safeParse({ address, label });
    if (!parsed.success) {
      setMessage({ ok: false, text: parsed.error.issues[0]?.message ?? "입력을 확인하세요." });
      return;
    }
    if (data.clients.some((c) => c.address.toLowerCase() === parsed.data.address.toLowerCase())) {
      setMessage({ ok: false, text: `이미 등록한 주소입니다: ${parsed.data.address}` });
      return;
    }
    if (await save([...data.clients, parsed.data], `${parsed.data.address}을(를) 등록했습니다. 몇 초 안에 접속할 수 있습니다.`)) {
      setAddress("");
      setLabel("");
    }
  };

  const remove = (target: AllowedClient) => {
    if (!data) return;
    if (!window.confirm(`${target.address}${target.label ? ` (${target.label})` : ""}의 접속 허용을 삭제할까요?`)) return;
    void save(
      data.clients.filter((c) => c !== target),
      `${target.address}을(를) 삭제했습니다.`,
    );
  };

  if (!data) return <ErrorBox message={error} />;

  const firstIpv4 = data.thisPcAddresses.find((a) => !a.includes(":"));

  return (
    <div className="space-y-4">
      <ErrorBox message={error} />

      {data.mode !== "multi" && (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
          현재 <b>단일 사용자 모드</b>라 다른 PC에서 접속할 수 없습니다. 설정 파일(config/agent.config.jsonc)의 <code>&quot;mode&quot;</code>를{" "}
          <code>&quot;multi&quot;</code>로 바꾸고 서버를 다시 시작하세요. (다중 사용자 모드는 로그인이 필요합니다)
        </div>
      )}
      {!data.enforced && (
        <div className="rounded-md border bg-muted/50 px-3 py-2 text-sm text-muted-foreground">
          개발 서버(npm run dev)로 실행 중입니다. 개발 서버는 이 PC(127.0.0.1)에서만 열리며 접속 허용 목록이 적용되지 않습니다. 다른 PC에서
          접속하려면 <code>npm run build</code> 후 <code>npm start</code>로 실행하세요.
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle>이 PC (자동 허용)</CardTitle>
          <CardDescription>에이전트를 실행하는 이 컴퓨터의 주소는 자동으로 허용됩니다. 주소가 바뀌어도 1분 안에 따라갑니다.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <div className="flex flex-wrap gap-1.5">
            <Badge variant="outline">127.0.0.1</Badge>
            {data.thisPcAddresses.map((a) => (
              <Badge key={a} variant="outline">
                {a}
              </Badge>
            ))}
          </div>
          {firstIpv4 && data.mode === "multi" && (
            <p className="text-xs text-muted-foreground">
              다른 PC에서 접속할 주소: <code>http://{firstIpv4}:{data.port}</code>
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>다른 PC 등록</CardTitle>
          <CardDescription>
            접속을 허용할 PC의 IP 주소를 등록합니다. 각 PC에서 <code>ipconfig</code>의 &quot;IPv4 주소&quot;로 확인할 수 있습니다. 대역(예:
            192.168.0.0/24)으로 등록하면 그 대역의 모든 PC가 허용됩니다. 허용된 PC에서도 로그인은 필요합니다.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void add();
            }}
            noValidate
          >
            <div className="space-y-1">
              <Label htmlFor="client-address">IP 주소</Label>
              <Input id="client-address" className="h-8 w-48 font-mono text-xs" placeholder="192.168.0.21" value={address} onChange={(e) => setAddress(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="client-label">이름 (선택)</Label>
              <Input id="client-label" className="h-8 w-56 text-xs" placeholder="김철수 노트북" value={label} onChange={(e) => setLabel(e.target.value)} />
            </div>
            <Button type="submit" size="sm" disabled={busy || !address.trim()}>
              <Plus aria-hidden />
              등록
            </Button>
          </form>
          {message && <p className={message.ok ? "text-xs text-success" : "text-xs text-destructive"}>{message.text}</p>}

          {data.clients.length === 0 ? (
            <p className="text-xs text-muted-foreground">등록한 PC가 없습니다.</p>
          ) : (
            <DataTable head={["IP 주소", "이름", ""]}>
              {data.clients.map((c) => (
                <tr key={c.address}>
                  <td className="px-3 py-2 font-mono text-xs">{c.address}</td>
                  <td className="px-3 py-2 text-xs">{c.label || "-"}</td>
                  <td className="px-3 py-2 text-right">
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-8 text-destructive"
                      disabled={busy}
                      aria-label={`${c.address} 삭제`}
                      title="삭제"
                      onClick={() => remove(c)}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  </td>
                </tr>
              ))}
            </DataTable>
          )}
        </CardContent>
      </Card>

      {data.fileAllowedIps.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>설정 파일의 허용 목록</CardTitle>
            <CardDescription>config/agent.config.jsonc의 network.allowedIps 값입니다. 함께 적용되며, 바꾸려면 설정 파일을 고치세요.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-1.5">
            {data.fileAllowedIps.map((a) => (
              <Badge key={a} variant="outline">
                {a}
              </Badge>
            ))}
          </CardContent>
        </Card>
      )}

      <p className="text-xs text-muted-foreground">
        Windows 방화벽도 앱 포트를 열어야 합니다. 서버 PC의 관리자 권한 PowerShell에서 한 번만 실행하세요:{" "}
        <code>.\scripts\setup-firewall.ps1</code> (같은 네트워크 대역에 포트를 열고, 실제 허용은 이 화면의 목록으로 합니다)
      </p>
    </div>
  );
}
