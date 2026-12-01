"use client";

/**
 * AdminModels – 모델 관리 화면 (설계서 §10) – [Phase 3]
 * =============================================================================
 *   ① 모델 지정: 빠른 모드 / 품질 모드 / 임베딩 모델 (관리자 정책으로 저장 → 즉시 반영)
 *   ② 등록 모델: 정책·파일·벤치마크 상태, [벤치마크] [사용/중지] [삭제]
 *   ③ 새 모델: [폴더 스캔] → 등록되지 않은 GGUF 파일 → 헤더 정보 확인 → [등록]
 */
import { FolderSearch, LoaderCircle, Trash2 } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label, Select } from "@/components/ui/form-controls";
import { fetchApi } from "@/lib/api-client";
import { formatBytes } from "@/lib/utils";
import { mutate, useApiData } from "@/lib/use-api";
import type { AdminPolicy, ModelBenchmark, ScannedModelFile } from "@/shared/schemas/admin";
import type { ModelInfo } from "@/shared/schemas/model";
import type { RuntimeStatus } from "@/shared/types/runtime";
import { DataTable, ErrorBox } from "./admin-shell";
import { ModelRegisterForm } from "./model-register-form";

interface PolicyResponse {
  policy: AdminPolicy;
  fileConfig: { fastModelId: string; qualityModelId: string; embeddingModelId: string };
}

export function AdminModels() {
  const models = useApiData<ModelInfo[]>("/api/admin/models");
  const policy = useApiData<PolicyResponse>("/api/admin/policy");
  const runtime = useApiData<RuntimeStatus>("/api/runtime");
  const [scanned, setScanned] = useState<ScannedModelFile[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [registering, setRegistering] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = () => Promise.all([models.reload(), policy.reload(), runtime.reload()]);

  const run = async (id: string, action: () => Promise<string | null>) => {
    setBusyId(id);
    setMessage(await action());
    await refresh();
    setBusyId(null);
  };

  const scan = async () => {
    setScanning(true);
    try {
      setScanned(await fetchApi<ScannedModelFile[]>("/api/admin/models/scan"));
      setMessage(null);
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setScanning(false);
    }
  };

  /** 모델 지정 변경 → 관리자 정책에 저장 */
  const assign = (key: "fastModelId" | "qualityModelId" | "embeddingModelId", value: string) =>
    run(key, () => mutate("/api/admin/policy", "PUT", { ...policy.data!.policy, [key]: value || undefined }));

  const list = models.data ?? [];
  const effective = {
    fastModelId: policy.data?.policy.fastModelId ?? policy.data?.fileConfig.fastModelId,
    qualityModelId: policy.data?.policy.qualityModelId ?? policy.data?.fileConfig.qualityModelId,
    embeddingModelId: policy.data?.policy.embeddingModelId ?? policy.data?.fileConfig.embeddingModelId,
  };
  const usable = (kind: ModelInfo["kind"]) => list.filter((m) => m.kind === kind && m.policyPassed && m.enabled);

  return (
    <div className="space-y-4">
      <ErrorBox message={models.error ?? policy.error ?? message} />

      {/* ① 모델 지정 */}
      <Card>
        <CardHeader>
          <CardTitle>모델 지정</CardTitle>
          <CardDescription>저장하면 바로 반영됩니다. 채팅 모델은 [모델 전환] 시 새 지정이 로드됩니다.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-3">
          {(
            [
              ["fastModelId", "빠른 모드", "chat"],
              ["qualityModelId", "품질 모드", "chat"],
              ["embeddingModelId", "임베딩(문서 검색)", "embedding"],
            ] as const
          ).map(([key, label, kind]) => (
            <div key={key} className="space-y-1">
              <Label htmlFor={key}>{label}</Label>
              <Select id={key} value={effective[key] ?? ""} onChange={(e) => void assign(key, e.target.value)} disabled={!policy.data || busyId === key}>
                {usable(kind).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName}
                  </option>
                ))}
                {effective[key] && !usable(kind).some((m) => m.id === effective[key]) && <option value={effective[key]}>{effective[key]} (사용 불가)</option>}
              </Select>
            </div>
          ))}
        </CardContent>
      </Card>

      {/* ② 등록 모델 */}
      <DataTable head={["모델", "종류", "출처·라이선스", "정책·파일", "벤치마크", "작업"]}>
        {list.map((m) => {
          const loaded = runtime.data?.modelId === m.id && runtime.data.state === "ready";
          const bench = m.benchmark as ModelBenchmark | null | undefined;
          return (
            <tr key={m.id} className={m.enabled ? "" : "opacity-60"}>
              <td className="px-3 py-2">
                <div className="font-medium">{m.displayName}</div>
                <div className="font-mono text-xs text-muted-foreground">{m.id}</div>
                <div className="mt-0.5 flex flex-wrap gap-1">
                  {loaded && <Badge variant="success">로드됨</Badge>}
                  {effective.fastModelId === m.id && <Badge variant="secondary">빠른</Badge>}
                  {effective.qualityModelId === m.id && <Badge variant="secondary">품질</Badge>}
                  {effective.embeddingModelId === m.id && <Badge variant="secondary">임베딩</Badge>}
                </div>
              </td>
              <td className="px-3 py-2 text-xs">
                {m.kind === "chat" ? "채팅" : m.kind === "embedding" ? "임베딩" : "자동완성"}
                <div className="text-muted-foreground">{m.quantization} · {m.paramsB}B · {m.layerCount}층</div>
              </td>
              <td className="px-3 py-2 text-xs">
                {m.vendor}({m.vendorCountry})<div className="text-muted-foreground">{m.license}</div>
              </td>
              <td className="px-3 py-2 text-xs">
                {m.policyPassed ? <Badge variant="success">정책 통과</Badge> : <Badge variant="destructive" title={m.policyViolations.join("\n")}>정책 위반</Badge>}
                <div className="mt-0.5">{m.fileExists ? formatBytes(m.fileSizeBytes ?? 0) : <span className="text-destructive">파일 없음</span>}</div>
              </td>
              <td className="px-3 py-2 text-xs">
                {bench ? (
                  <span title={bench.cases.map((c) => `${c.ok ? "✔" : "✘"} ${c.name}: ${c.detail}`).join("\n")}>
                    Tool {Math.round(bench.toolAccuracy * 100)}% · {bench.tokensPerSec ?? "?"} tok/s
                    {/* [Phase 4] 품질 평가 세트별 통과율 (관리 → 품질 평가) */}
                    {bench.eval && (
                      <span className="block text-muted-foreground" title={`평가 ${new Date(bench.eval.evaluatedAt).toLocaleString("ko-KR")}`}>
                        평가 Tool {bench.eval.tool !== null ? `${Math.round(bench.eval.tool * 100)}%` : "-"} · 문서{" "}
                        {bench.eval.rag !== null ? `${Math.round(bench.eval.rag * 100)}%` : "-"} · 데이터{" "}
                        {bench.eval.data !== null ? `${Math.round(bench.eval.data * 100)}%` : "-"}
                      </span>
                    )}
                  </span>
                ) : (
                  <span className="text-muted-foreground">없음</span>
                )}
              </td>
              <td className="px-3 py-2">
                <div className="flex flex-wrap gap-1">
                  {loaded && m.kind === "chat" && (
                    <Button size="sm" variant="outline" disabled={busyId !== null} onClick={() => void run(m.id, () => mutate(`/api/admin/models/${m.id}/benchmark`, "POST"))}>
                      {busyId === m.id && <LoaderCircle className="animate-spin" aria-hidden />}
                      벤치마크
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" disabled={busyId !== null} onClick={() => void run(m.id, () => mutate(`/api/admin/models/${m.id}`, "PATCH", { enabled: !m.enabled }))}>
                    {m.enabled ? "사용 중지" : "사용"}
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-8 text-destructive"
                    disabled={busyId !== null}
                    aria-label={`${m.displayName} 삭제`}
                    title="삭제 (파일은 data/models/trash로 이동)"
                    onClick={() => void run(m.id, () => mutate(`/api/admin/models/${m.id}`, "DELETE"))}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </div>
              </td>
            </tr>
          );
        })}
      </DataTable>

      {/* ③ 새 모델 */}
      <Card>
        <CardHeader>
          <CardTitle>새 모델 등록</CardTitle>
          <CardDescription>GGUF 파일을 data/models/ 폴더에 반입한 뒤 스캔하세요. 출처·라이선스 정책을 통과해야 등록됩니다.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Button size="sm" onClick={() => void scan()} disabled={scanning}>
            {scanning ? <LoaderCircle className="animate-spin" aria-hidden /> : <FolderSearch aria-hidden />}
            폴더 스캔
          </Button>
          {scanned && scanned.length === 0 && <p className="text-sm text-muted-foreground">등록되지 않은 GGUF 파일이 없습니다.</p>}
          {scanned?.map((file) => (
            <div key={file.file} className="space-y-2 rounded-md border p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono font-medium">{file.file}</span>
                <span className="text-xs text-muted-foreground">{formatBytes(file.sizeBytes)}</span>
                {file.catalog && <Badge variant="success">반입 승인 목록</Badge>}
                {file.policyViolations.length > 0 && <Badge variant="destructive">헤더 정책 위반</Badge>}
                <Button size="sm" variant="outline" className="ml-auto" disabled={Boolean(file.error)} onClick={() => setRegistering(registering === file.file ? null : file.file)}>
                  {registering === file.file ? "닫기" : "등록"}
                </Button>
              </div>
              {file.metadata && (
                <p className="text-xs text-muted-foreground">
                  {file.metadata.name ?? "이름 없음"} · {file.metadata.architecture} · {file.metadata.quantization} · {file.metadata.layerCount}층 · 컨텍스트{" "}
                  {file.metadata.maxContext?.toLocaleString("ko-KR")} · 토크나이저 {file.metadata.tokenizer ?? "?"}
                  {file.metadata.isEmbedding && " · 임베딩 모델"}
                </p>
              )}
              {file.error && <p className="text-xs text-destructive">헤더를 읽을 수 없습니다: {file.error}</p>}
              {file.policyViolations.map((v) => (
                <p key={v} className="text-xs text-destructive">
                  {v}
                </p>
              ))}
              {registering === file.file && (
                <ModelRegisterForm
                  scanned={file}
                  onDone={() => {
                    setRegistering(null);
                    void scan();
                    void refresh();
                  }}
                />
              )}
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
