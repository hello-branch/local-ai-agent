"use client";

/**
 * AdminDashboard – 관리자 대시보드 (설계서 §13) – [Phase 3]
 * =============================================================================
 *   - 하드웨어 변경 감지 알림 (증설 시) + 현재 티어와 추천 모델
 *   - 런타임·대기열 상태
 *   - 사용자별 사용량 (오늘 / 최근 7일)
 *   - 최근 7일 종료 사유 분포·평균 생성 속도
 *   [Phase 4]
 *   - 최근 7일 일별 사용 추이 (웹·IDE 누적 막대)
 *   - 문서·OCR 처리 현황 (검토 필요·기울기 보정·VLM 보정)
 *   - 코드 자동완성 서버, 플러그인, 최근 품질 평가 요약
 *   - 운영 경고 카드 (설정 파일 오류·플러그인 재승인/오류) – 맨 위
 * 10초마다 자동 갱신한다.
 */
import { BarChart3, Code2, Cpu, FileScan, FlaskConical, Gauge, Puzzle, TriangleAlert, Users } from "lucide-react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatNumber } from "@/lib/utils";
import { mutate, useApiData } from "@/lib/use-api";
import { STOP_REASON_LABELS, type StopReason } from "@/shared/types/agent-events";
import type { RuntimeStatus } from "@/shared/types/runtime";
import type { EvalRunInfo } from "@/shared/schemas/admin";
import type { OperationalWarning } from "@/shared/types/operational-warning";
import { DataTable, ErrorBox } from "./admin-shell";
import { OperationalWarnings } from "./operational-warnings";
import { UsageTrendChart, type DailyUsage } from "./usage-trend-chart";

interface UsageRow {
  userId: string | null;
  username: string | null;
  runs: number;
  runTokens: number;
  gatewayRequests: number;
  gatewayTokens: number;
}
interface Snapshot {
  cpu: string;
  ramGb: number;
  gpu: string | null;
  vramGb: number | null;
  tier: string;
}
interface Dashboard {
  mode: "single" | "multi";
  usageToday: UsageRow[];
  usageWeek: UsageRow[];
  runsWeek: { stopReasons: Record<string, number>; avgTokensPerSec: number | null; total: number };
  queue: { running: number; waiting: number; capacity: number; waitingUsers: number };
  runtime: RuntimeStatus;
  tier: {
    tier: string;
    snapshot: Snapshot;
    recommendations: { role: string; id: string; name: string; sizeGb: number; registered: boolean }[];
    notice: { previous: Snapshot; current: Snapshot; detectedAt: string } | null;
  };
  // ---- Phase 4 ----
  trend: DailyUsage[];
  ocr: {
    documents: Record<string, number>;
    ocrPages: number;
    reviewPages: number;
    deskewedPages: number;
    vlm: {
      enabled: boolean;
      unavailableReason: string | null;
      running: boolean;
      counts: { pending: number; done: number; accepted: number; failed: number };
      lastRunAt: string | null;
      lastError: string | null;
    };
  };
  completion: { enabled: boolean; state: string; modelId: string; modelName: string | null; lastError: string | null };
  plugins: { total: number; enabled: number; changed: number; error: number };
  latestEval: EvalRunInfo | null;
  /** 운영 경고 (설정 파일 오류·플러그인 상태). 예전 서버 응답에는 없을 수 있다. */
  warnings?: OperationalWarning[];
}

const EVAL_SET_SHORT: Record<string, string> = { tool: "Tool", rag: "문서", data: "데이터" };

const describeHardware = (s: Snapshot) => `RAM ${s.ramGb}GB · ${s.gpu ? `${s.gpu} ${s.vramGb}GB` : "GPU 없음"}`;

export function AdminDashboard() {
  const { data, error, reload } = useApiData<Dashboard>("/api/admin/dashboard", 10_000);

  if (!data) return <ErrorBox message={error} />;
  const week = new Map(data.usageWeek.map((u) => [u.userId, u]));
  const reasons = Object.entries(data.runsWeek.stopReasons).sort((a, b) => b[1] - a[1]);

  return (
    <div className="space-y-4">
      <ErrorBox message={error} />

      {/* 운영 경고: 설정 파일 오류(마지막 정상 설정으로 동작 중)·플러그인 재승인/오류 */}
      <OperationalWarnings warnings={data.warnings ?? []} />

      {/* 증설 감지 알림 */}
      {data.tier.notice && (
        <div className="flex flex-wrap items-start gap-3 rounded-lg border border-warning bg-warning/10 p-3 text-sm">
          <TriangleAlert className="mt-0.5 size-5 shrink-0 text-warning" aria-hidden />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="font-medium">하드웨어 변경이 감지되었습니다 ({new Date(data.tier.notice.detectedAt).toLocaleString("ko-KR")})</p>
            <p className="text-muted-foreground">
              이전: {describeHardware(data.tier.notice.previous)} → 현재: {describeHardware(data.tier.notice.current)} (티어 {data.tier.notice.current.tier})
            </p>
            <p className="text-muted-foreground">아래 추천 모델을 확인하고, 필요하면 모델을 반입·등록한 뒤 [모델 전환]으로 다시 로드하세요.</p>
          </div>
          <Button size="sm" variant="outline" onClick={() => void mutate("/api/admin/hardware-notice", "POST").then(reload)}>
            확인
          </Button>
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5">
              <Cpu className="size-4" aria-hidden />
              하드웨어 · 티어 {data.tier.tier}
            </CardTitle>
            <CardDescription>{data.tier.snapshot.cpu}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <p>{describeHardware(data.tier.snapshot)}</p>
            <ul className="space-y-1 text-xs">
              {data.tier.recommendations.map((r) => (
                <li key={`${r.role}-${r.id}`} className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline">{r.role}</Badge>
                  <span>{r.name}</span>
                  <span className="text-muted-foreground">~{r.sizeGb}GB</span>
                  {r.registered ? <Badge variant="success">등록됨</Badge> : <Badge variant="secondary">반입 필요</Badge>}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5">
              <Gauge className="size-4" aria-hidden />
              런타임 · 대기열
            </CardTitle>
            <CardDescription>{data.mode === "multi" ? "다중 사용자 모드" : "단일 사용자 모드"}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-1 text-sm">
            <p>
              모델: {data.runtime.modelName ?? "로드 안 됨"} <Badge variant={data.runtime.state === "ready" ? "success" : "secondary"}>{data.runtime.state}</Badge>
            </p>
            <p>
              슬롯 {data.queue.capacity} · 추론 중 {data.queue.running} · 대기 {data.queue.waiting}
              {data.queue.waitingUsers > 0 && ` (사용자 ${data.queue.waitingUsers}명)`}
            </p>
            <p className="text-muted-foreground">
              최근 7일 평균 속도: {data.runsWeek.avgTokensPerSec !== null ? `${data.runsWeek.avgTokensPerSec.toFixed(1)} tok/s` : "기록 없음"}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>최근 7일 실행 결과</CardTitle>
            <CardDescription>전체 {formatNumber(data.runsWeek.total)}건</CardDescription>
          </CardHeader>
          <CardContent className="space-y-1.5 text-xs">
            {reasons.length === 0 && <p className="text-muted-foreground">실행 기록이 없습니다.</p>}
            {reasons.map(([reason, count]) => (
              <div key={reason} className="space-y-0.5">
                <div className="flex justify-between">
                  <span>{STOP_REASON_LABELS[reason as StopReason] ?? reason}</span>
                  <span className="text-muted-foreground">{count}건</span>
                </div>
                {/* 간단한 막대 (차트 라이브러리 없이) */}
                <div className="h-1.5 rounded-full bg-muted">
                  <div
                    className={reason === "completed" ? "h-1.5 rounded-full bg-success" : "h-1.5 rounded-full bg-warning"}
                    style={{ width: `${Math.max(3, (count / data.runsWeek.total) * 100)}%` }}
                  />
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      {/* [Phase 4] 일별 추이 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            <BarChart3 className="size-4" aria-hidden />
            최근 7일 토큰 사용 추이
          </CardTitle>
          <CardDescription>날짜별 웹 Agent와 IDE 사용량 (평가 실행은 제외)</CardDescription>
        </CardHeader>
        <CardContent>
          <UsageTrendChart data={data.trend} />
        </CardContent>
      </Card>

      {/* [Phase 4] 문서·OCR / 자동완성·플러그인 / 품질 평가 */}
      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5">
              <FileScan className="size-4" aria-hidden />
              문서 · OCR 처리
            </CardTitle>
            <CardDescription>
              문서 {formatNumber(Object.values(data.ocr.documents).reduce((a, b) => a + b, 0))}건 (처리 중 {formatNumber((data.ocr.documents.pending ?? 0) + (data.ocr.documents.processing ?? 0))} · 오류{" "}
              {formatNumber(data.ocr.documents.error ?? 0)})
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-1 text-sm">
            <p>
              OCR 페이지 {formatNumber(data.ocr.ocrPages)} · 검토 필요 {formatNumber(data.ocr.reviewPages)} · 기울기 보정 {formatNumber(data.ocr.deskewedPages)}
            </p>
            <p className="text-xs text-muted-foreground">
              VLM 보정:{" "}
              {data.ocr.vlm.enabled
                ? `대기 ${data.ocr.vlm.counts.pending} · 후보 ${data.ocr.vlm.counts.done} · 자동 채택 ${data.ocr.vlm.counts.accepted} · 실패 ${data.ocr.vlm.counts.failed}`
                : "꺼짐 (ocr.vlm.enabled)"}
              {data.ocr.vlm.running && " · 진행 중"}
            </p>
            {data.ocr.vlm.enabled && data.ocr.vlm.unavailableReason && <p className="text-xs text-warning">{data.ocr.vlm.unavailableReason}</p>}
            {data.ocr.vlm.enabled && !data.ocr.vlm.unavailableReason && data.ocr.vlm.counts.pending > 0 && (
              <Button size="sm" variant="outline" onClick={() => void mutate("/api/admin/ocr-correction", "POST").then(reload)}>
                지금 보정
              </Button>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5">
              <Code2 className="size-4" aria-hidden />
              자동완성 · 플러그인
            </CardTitle>
            <CardDescription>IDE 탭 자동완성(FIM)과 사내 시스템 연결</CardDescription>
          </CardHeader>
          <CardContent className="space-y-1.5 text-sm">
            <p className="flex flex-wrap items-center gap-1.5">
              자동완성:{" "}
              {data.completion.enabled ? (
                <>
                  {data.completion.modelName ?? data.completion.modelId}
                  <Badge variant={data.completion.state === "ready" ? "success" : data.completion.state === "error" ? "destructive" : "secondary"}>
                    {data.completion.state}
                  </Badge>
                </>
              ) : (
                <span className="text-muted-foreground">꺼짐 (T2 이상 권장)</span>
              )}
            </p>
            {data.completion.lastError && <p className="text-xs text-destructive">{data.completion.lastError}</p>}
            <p className="flex flex-wrap items-center gap-1.5">
              <Puzzle className="size-3.5" aria-hidden />
              플러그인 {data.plugins.total}개 · 사용 {data.plugins.enabled}
              {data.plugins.changed > 0 && <Badge variant="warning">재승인 필요 {data.plugins.changed}</Badge>}
              {data.plugins.error > 0 && <Badge variant="destructive">오류 {data.plugins.error}</Badge>}
            </p>
            <Link href="/admin/plugins" className="text-xs text-primary underline-offset-2 hover:underline">
              플러그인 관리
            </Link>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5">
              <FlaskConical className="size-4" aria-hidden />
              최근 품질 평가
            </CardTitle>
            <CardDescription>
              {data.latestEval ? `${new Date(data.latestEval.startedAt).toLocaleString("ko-KR")} · ${data.latestEval.modelId ?? "-"}` : "평가 기록 없음"}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-1 text-sm">
            {data.latestEval?.status === "running" && (
              <p>
                진행 중 {data.latestEval.done}/{data.latestEval.total}
              </p>
            )}
            {(data.latestEval?.summary ?? []).map((s) => (
              <p key={s.set}>
                {EVAL_SET_SHORT[s.set] ?? s.set}: {Math.round(s.accuracy * 100)}% ({s.passed}/{s.total})
              </p>
            ))}
            <Link href="/admin/eval" className="text-xs text-primary underline-offset-2 hover:underline">
              품질 평가 열기
            </Link>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            <Users className="size-4" aria-hidden />
            사용자별 사용량
          </CardTitle>
          <CardDescription>웹 Agent 실행 + IDE 게이트웨이 (토큰은 입력+출력 합계)</CardDescription>
        </CardHeader>
        <CardContent>
          <DataTable head={["사용자", "오늘 실행", "오늘 토큰", "오늘 IDE 요청", "7일 실행", "7일 토큰"]}>
            {data.usageToday.map((u) => {
              const w = week.get(u.userId);
              return (
                <tr key={u.userId ?? "none"}>
                  <td className="px-3 py-2 font-medium">{u.username ?? "(알 수 없음)"}</td>
                  <td className="px-3 py-2">{formatNumber(u.runs)}</td>
                  <td className="px-3 py-2">{formatNumber(u.runTokens + u.gatewayTokens)}</td>
                  <td className="px-3 py-2">{formatNumber(u.gatewayRequests)}</td>
                  <td className="px-3 py-2">{formatNumber(w?.runs ?? 0)}</td>
                  <td className="px-3 py-2">{formatNumber((w?.runTokens ?? 0) + (w?.gatewayTokens ?? 0))}</td>
                </tr>
              );
            })}
          </DataTable>
        </CardContent>
      </Card>
    </div>
  );
}
