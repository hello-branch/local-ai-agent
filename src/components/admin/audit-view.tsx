"use client";

/**
 * AuditView – 감사 로그·실행 기록 (설계서 §13) – [Phase 3]
 * =============================================================================
 * 관리자 화면(/admin/audit)과 내 계정(/account)에서 함께 쓴다.
 * 서버가 권한에 맞춰 범위를 정한다: 관리자는 전체(사용자 선택 가능), 일반 사용자는 본인 것만.
 *
 * 탭
 *   - 감사 로그: Tool 호출(쉘 명령·diff 등 상세)·승인·관리 작업·로그인. 종류로 거르고 [더 보기]로 이어 본다.
 *   - 실행 기록: Agent 실행 1건 요약 (모델·토큰·시간·종료 사유)
 * 관리자에게는 [기록 정리](LogPurgePanel)가 함께 보인다: 기간 지정 삭제·전체 초기화.
 */
import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/form-controls";
import { ApiClientError, fetchApi } from "@/lib/api-client";
import { cn, formatDuration, formatNumber } from "@/lib/utils";
import type { AuditKind, AuditRecord, RunSummary } from "@/shared/schemas/admin";
import type { UserInfo } from "@/shared/schemas/auth";
import { STOP_REASON_LABELS, type StopReason } from "@/shared/types/agent-events";
import { DataTable, ErrorBox } from "./admin-shell";
import { LogPurgePanel } from "./log-purge-panel";

const KIND_LABELS: Record<AuditKind, string> = { tool: "Tool", approval: "승인", admin: "관리", auth: "인증" };
const PAGE = 50;

export function AuditView({ admin }: { admin: boolean }) {
  const [tab, setTab] = useState<"audit" | "runs">("audit");
  const [kind, setKind] = useState<AuditKind | "">("");
  const [userId, setUserId] = useState("");
  const [users, setUsers] = useState<UserInfo[]>([]);
  const [records, setRecords] = useState<AuditRecord[]>([]);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 관리자는 사용자 필터 목록을 불러온다.
  useEffect(() => {
    if (admin) void fetchApi<UserInfo[]>("/api/admin/users").then(setUsers).catch(() => setUsers([]));
  }, [admin]);

  /** 조회 (append=true면 이어서 더 보기) */
  const load = useCallback(
    async (append: boolean) => {
      try {
        const params = new URLSearchParams({ limit: String(PAGE) });
        if (userId) params.set("userId", userId);
        if (tab === "audit") {
          if (kind) params.set("kind", kind);
          if (append && records.length > 0) params.set("before", String(records.at(-1)!.id));
          const page = await fetchApi<AuditRecord[]>(`/api/audit?${params}`);
          setRecords(append ? [...records, ...page] : page);
          setHasMore(page.length === PAGE);
        } else {
          if (append && runs.length > 0) params.set("before", runs.at(-1)!.startedAt);
          const page = await fetchApi<RunSummary[]>(`/api/runs?${params}`);
          setRuns(append ? [...runs, ...page] : page);
          setHasMore(page.length === PAGE);
        }
        setError(null);
      } catch (e) {
        setError(e instanceof ApiClientError ? e.message : String(e));
      }
    },
    // records·runs는 "더 보기"에서만 쓰이므로 의존성에 넣지 않는다(필터 변경 시에만 새로 조회).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tab, kind, userId],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {(["audit", "runs"] as const).map((t) => (
          <Button key={t} size="sm" variant={tab === t ? "default" : "outline"} onClick={() => setTab(t)}>
            {t === "audit" ? "감사 로그" : "실행 기록"}
          </Button>
        ))}
        {tab === "audit" && (
          <Select aria-label="종류" className="h-8 w-auto text-xs" value={kind} onChange={(e) => setKind(e.target.value as AuditKind | "")}>
            <option value="">모든 종류</option>
            {Object.entries(KIND_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        )}
        {admin && (
          <Select aria-label="사용자" className="h-8 w-auto text-xs" value={userId} onChange={(e) => setUserId(e.target.value)}>
            <option value="">모든 사용자</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.displayName} ({u.username})
              </option>
            ))}
          </Select>
        )}
      </div>
      {admin && <LogPurgePanel onPurged={() => void load(false)} />}
      <ErrorBox message={error} />

      {tab === "audit" ? (
        <DataTable head={["시각", "사용자", "종류", "작업", "대상", "결과", "상세"]}>
          {records.map((r) => (
            <tr key={r.id}>
              <td className="px-3 py-2 text-xs whitespace-nowrap text-muted-foreground">{new Date(r.at).toLocaleString("ko-KR")}</td>
              <td className="px-3 py-2 text-xs">{r.username ?? "-"}</td>
              <td className="px-3 py-2">
                <Badge variant="outline">{KIND_LABELS[r.kind]}</Badge>
              </td>
              <td className="px-3 py-2 font-mono text-xs">{r.action}</td>
              <td className="px-3 py-2 text-xs">{r.target ?? ""}</td>
              <td className="px-3 py-2">{r.ok ? <Badge variant="success">성공</Badge> : <Badge variant="destructive">실패</Badge>}</td>
              <td className="max-w-[28rem] px-3 py-2 text-xs">
                {r.detail !== null && (
                  <details>
                    <summary className="cursor-pointer text-muted-foreground">보기{r.ip ? ` · ${r.ip}` : ""}</summary>
                    <pre className="mt-1 max-h-60 overflow-auto rounded bg-muted p-2 whitespace-pre-wrap">{JSON.stringify(r.detail, null, 2)}</pre>
                  </details>
                )}
              </td>
            </tr>
          ))}
        </DataTable>
      ) : (
        <DataTable head={["시작", "사용자", "경로·모드", "모델", "결과", "단계·Tool", "토큰", "시간", "질문"]}>
          {runs.map((r) => (
            <tr key={r.id}>
              <td className="px-3 py-2 text-xs whitespace-nowrap text-muted-foreground">{new Date(r.startedAt).toLocaleString("ko-KR")}</td>
              <td className="px-3 py-2 text-xs">{r.username ?? "-"}</td>
              <td className="px-3 py-2 text-xs">
                {r.channel === "ide" ? "IDE" : "웹"} · {r.mode}
              </td>
              <td className="px-3 py-2 font-mono text-xs">{r.modelId}</td>
              <td className="px-3 py-2">
                <Badge variant={r.stopReason === "completed" ? "success" : r.stopReason === "error" ? "destructive" : "warning"}>
                  {STOP_REASON_LABELS[r.stopReason as StopReason] ?? r.stopReason}
                </Badge>
              </td>
              <td className="px-3 py-2 text-xs">
                {r.iterations} · {r.toolCalls}
              </td>
              <td className="px-3 py-2 text-xs">{formatNumber(r.totalTokens)}</td>
              <td className="px-3 py-2 text-xs">{formatDuration(r.elapsedMs)}</td>
              <td className={cn("max-w-[20rem] truncate px-3 py-2 text-xs")} title={r.questionPreview}>
                {r.questionPreview}
              </td>
            </tr>
          ))}
        </DataTable>
      )}
      {hasMore && (
        <Button size="sm" variant="outline" onClick={() => void load(true)}>
          더 보기
        </Button>
      )}
    </div>
  );
}
