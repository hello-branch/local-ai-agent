"use client";

/**
 * AdminEval – 한국어 품질 평가 (설계서 §12) – [Phase 4]
 * =============================================================================
 *   ① 평가 시작: 세트(Tool·문서·데이터) 선택 + 세트당 문항 수 제한(빠른 확인용)
 *   ② 진행 상황: 진행 중이면 3초마다 갱신, [중지]
 *   ③ 최근 평가 목록: 모델·세트별 통과율 → 선택하면 문항별 결과(질문·답변·호출 Tool·판정)
 * 문항은 eval/*.jsonl, 평가용 문서·데이터는 eval/fixtures/ 에 있다(README 참고).
 */
import { FlaskConical, Play, Square } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/form-controls";
import { formatNumber } from "@/lib/utils";
import { mutate, useApiData } from "@/lib/use-api";
import { EVAL_SET_LABELS, type EvalCaseResult, type EvalRunInfo, type EvalSetName } from "@/shared/schemas/admin";
import { DataTable, ErrorBox } from "./admin-shell";

interface EvalOverview {
  sets: { set: EvalSetName; count: number; error: string | null }[];
  runningId: string | null;
  runs: EvalRunInfo[];
  activeModel: string | null;
  evalDir: string;
}

/** 세부 지표 이름 */
const METRIC_LABELS: Record<string, string> = {
  completed: "정상 종료",
  toolSelection: "Tool 선택",
  toolUsed: "필요 Tool 사용",
  argsValid: "인자 유효",
  answerAny: "정답 포함",
  answerAll: "필수어 포함",
  citation: "출처 표기",
  refusal: "근거 없음 거부",
};

const STATUS_LABEL: Record<EvalRunInfo["status"], { label: string; variant: "success" | "secondary" | "warning" | "destructive" }> = {
  running: { label: "진행 중", variant: "secondary" },
  completed: { label: "완료", variant: "success" },
  cancelled: { label: "중지됨", variant: "warning" },
  error: { label: "오류", variant: "destructive" },
};

const percent = (v: number) => `${Math.round(v * 100)}%`;

/** 평가 실행 상세 (세트 점수 + 문항 표) */
function EvalRunDetail({ runId }: { runId: string }) {
  const { data, error } = useApiData<{ run: EvalRunInfo; results: EvalCaseResult[] }>(`/api/admin/eval/${runId}`, 5_000);
  const [onlyFailed, setOnlyFailed] = useState(false);
  if (!data) return <ErrorBox message={error} />;
  const rows = onlyFailed ? data.results.filter((r) => !r.passed) : data.results;
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        {(data.run.summary ?? []).map((s) => (
          <Card key={s.set}>
            <CardHeader>
              <CardTitle>{EVAL_SET_LABELS[s.set]}</CardTitle>
              <CardDescription>
                통과 {s.passed}/{s.total} · 평균 {(s.avgDurationMs / 1000).toFixed(1)}초
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-1 text-xs">
              <p className="text-2xl font-semibold">{percent(s.accuracy)}</p>
              {Object.entries(s.metrics).map(([key, value]) => (
                <div key={key} className="flex justify-between">
                  <span>{METRIC_LABELS[key] ?? key}</span>
                  <span className="text-muted-foreground">{percent(value)}</span>
                </div>
              ))}
            </CardContent>
          </Card>
        ))}
      </div>
      <label className="flex items-center gap-1.5 text-sm">
        <input type="checkbox" checked={onlyFailed} onChange={(e) => setOnlyFailed(e.target.checked)} />
        실패한 문항만 보기
      </label>
      <DataTable head={["문항", "결과", "질문", "답변", "호출 Tool", "판정", "시간"]}>
        {rows.map((r) => (
          <tr key={`${r.set}-${r.caseId}`} className="align-top">
            <td className="px-3 py-2 font-mono text-xs whitespace-nowrap">{r.caseId}</td>
            <td className="px-3 py-2">{r.passed ? <Badge variant="success">통과</Badge> : <Badge variant="destructive">실패</Badge>}</td>
            <td className="max-w-56 px-3 py-2 text-xs">{r.question}</td>
            <td className="max-w-80 px-3 py-2 text-xs">
              <p className="line-clamp-4 whitespace-pre-wrap" title={r.answer}>
                {r.answer || "(답변 없음)"}
              </p>
              {r.error && <p className="mt-1 text-destructive">{r.error}</p>}
            </td>
            <td className="px-3 py-2 text-xs">
              {r.tools.length === 0 ? "-" : r.tools.map((t, i) => <div key={i} className={t.ok ? "" : "text-destructive"}>{t.name}</div>)}
            </td>
            <td className="px-3 py-2 text-xs whitespace-nowrap">
              {Object.entries(r.scores)
                .filter(([, v]) => v !== null)
                .map(([k, v]) => (
                  <div key={k} className={v ? "text-success" : "text-destructive"}>
                    {v ? "✓" : "✗"} {METRIC_LABELS[k] ?? k}
                  </div>
                ))}
            </td>
            <td className="px-3 py-2 text-xs whitespace-nowrap">
              {(r.durationMs / 1000).toFixed(1)}초
              <br />
              <span className="text-muted-foreground">{formatNumber(r.tokens)} 토큰</span>
            </td>
          </tr>
        ))}
      </DataTable>
    </div>
  );
}

export function AdminEval() {
  const [selectedSets, setSelectedSets] = useState<EvalSetName[]>(["tool", "rag", "data"]);
  const [limit, setLimit] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const { data, error, reload } = useApiData<EvalOverview>("/api/admin/eval", 3_000);

  if (!data) return <ErrorBox message={error} />;
  const running = data.runs.find((r) => r.id === data.runningId) ?? null;
  const shownRun = selectedRun ?? data.runs[0]?.id ?? null;

  const start = async () => {
    const limitPerSet = limit.trim() ? Number(limit) : undefined;
    if (limitPerSet !== undefined && (!Number.isInteger(limitPerSet) || limitPerSet < 1)) {
      setMessage("세트당 문항 수는 1 이상의 정수로 입력하세요.");
      return;
    }
    setMessage(await mutate("/api/admin/eval", "POST", { sets: selectedSets, ...(limitPerSet ? { limitPerSet } : {}) }));
    setSelectedRun(null);
    await reload();
  };

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-lg font-semibold">품질 평가</h1>
        <p className="text-sm text-muted-foreground">
          지금 실행 중인 모델({data.activeModel ?? "로드 안 됨"})로 평가 문항을 실제 Agent로 실행하고 채점합니다. 사용자 채팅이 항상 먼저 처리됩니다.
        </p>
      </div>
      <ErrorBox message={error ?? message} />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            <FlaskConical className="size-4" aria-hidden />
            평가 시작
          </CardTitle>
          <CardDescription>
            문항 폴더: <code className="break-all">{data.evalDir}</code> · T1(GTX 1650)에서는 문항당 수십 초 걸릴 수 있습니다.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
            {data.sets.map((s) => (
              <label key={s.set} className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  disabled={s.count === 0}
                  checked={selectedSets.includes(s.set)}
                  onChange={(e) =>
                    setSelectedSets((prev) => (e.target.checked ? [...prev, s.set] : prev.filter((x) => x !== s.set)))
                  }
                />
                {EVAL_SET_LABELS[s.set]} <span className="text-muted-foreground">{s.count}문항</span>
                {s.error && <span className="text-xs text-destructive">{s.error}</span>}
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="eval-limit">세트당 문항 수 (비우면 전부)</Label>
              <Input id="eval-limit" className="h-8 w-32" inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} />
            </div>
            {running ? (
              <Button size="sm" variant="outline" onClick={() => void mutate("/api/admin/eval", "DELETE").then(setMessage).then(reload)}>
                <Square aria-hidden />
                중지
              </Button>
            ) : (
              <Button size="sm" disabled={selectedSets.length === 0} onClick={() => void start()}>
                <Play aria-hidden />
                평가 시작
              </Button>
            )}
          </div>
          {running && (
            <div className="space-y-1 text-sm">
              <p>
                진행 중: {running.done}/{running.total} 문항
              </p>
              <div className="h-2 rounded-full bg-muted">
                <div className="h-2 rounded-full bg-primary transition-all" style={{ width: `${(running.done / Math.max(1, running.total)) * 100}%` }} />
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <DataTable head={["시작", "모델", "세트", "상태", "Tool", "문서", "데이터", "실행자"]}>
        {data.runs.map((run) => {
          const score = (set: EvalSetName) => {
            const s = run.summary?.find((x) => x.set === set);
            return s ? `${percent(s.accuracy)} (${s.passed}/${s.total})` : "-";
          };
          const status = STATUS_LABEL[run.status];
          return (
            <tr
              key={run.id}
              className={run.id === shownRun ? "cursor-pointer bg-secondary/50" : "cursor-pointer hover:bg-muted/50"}
              onClick={() => setSelectedRun(run.id)}
            >
              <td className="px-3 py-2 text-xs whitespace-nowrap">{new Date(run.startedAt).toLocaleString("ko-KR")}</td>
              <td className="px-3 py-2 text-xs">{run.modelId ?? "-"}</td>
              <td className="px-3 py-2 text-xs">{run.sets.join(", ")}</td>
              <td className="px-3 py-2">
                <Badge variant={status.variant}>{status.label}</Badge>
                {run.status === "running" && <span className="ml-1 text-xs">{run.done}/{run.total}</span>}
              </td>
              <td className="px-3 py-2 text-xs">{score("tool")}</td>
              <td className="px-3 py-2 text-xs">{score("rag")}</td>
              <td className="px-3 py-2 text-xs">{score("data")}</td>
              <td className="px-3 py-2 text-xs">{run.startedBy ?? "-"}</td>
            </tr>
          );
        })}
      </DataTable>
      {data.runs.length === 0 && <p className="text-center text-sm text-muted-foreground">평가 기록이 없습니다.</p>}

      {shownRun && <EvalRunDetail key={shownRun} runId={shownRun} />}
    </div>
  );
}
