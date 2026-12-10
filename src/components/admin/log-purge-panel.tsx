"use client";

/**
 * LogPurgePanel – 감사 로그·실행 기록 정리 (관리자 전용, 관리 → 감사 로그 화면)
 * =============================================================================
 * 대상(감사 로그 / 실행 기록 / 둘 다)과 범위(N일 이전 / 전체)를 골라 DELETE /api/admin/logs를 호출한다.
 * 되돌릴 수 없으므로 실행 전에 확인 창을 띄운다. 삭제 사실은 서버가 감사 로그에 한 건 남긴다.
 */
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/form-controls";
import { ApiClientError, fetchApi } from "@/lib/api-client";
import type { LogPurgeInput, LogPurgeResult } from "@/shared/schemas/admin";

const TARGET_LABELS: Record<LogPurgeInput["target"], string> = {
  audit: "감사 로그",
  runs: "실행 기록",
  all: "감사 로그 + 실행 기록",
};

/** 범위 선택지 ("" = 전체 초기화) */
const RANGES = [
  { value: "30", label: "30일 이전 기록" },
  { value: "90", label: "90일 이전 기록" },
  { value: "180", label: "180일 이전 기록" },
  { value: "365", label: "1년 이전 기록" },
  { value: "", label: "전체 (초기화)" },
];

export function LogPurgePanel({ onPurged }: { onPurged: () => void }) {
  const [target, setTarget] = useState<LogPurgeInput["target"]>("audit");
  const [range, setRange] = useState("90");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const purge = async () => {
    const rangeLabel = RANGES.find((r) => r.value === range)?.label ?? "";
    const warning =
      target !== "audit"
        ? "\n\n실행 기록은 일일 토큰 한도 계산에도 쓰입니다. 오늘 기록을 지우면 오늘 사용량도 0부터 다시 셉니다."
        : "";
    if (!window.confirm(`${TARGET_LABELS[target]}의 ${rangeLabel}을 삭제합니다. 되돌릴 수 없습니다.${warning}\n\n계속할까요?`)) return;

    setBusy(true);
    try {
      const body: LogPurgeInput = { target, ...(range ? { olderThanDays: Number(range) } : {}) };
      const result = await fetchApi<LogPurgeResult>("/api/admin/logs", { method: "DELETE", body: JSON.stringify(body) });
      setMessage({
        ok: true,
        text: `삭제했습니다 – 감사 로그 ${result.auditLogs.toLocaleString("ko-KR")}건, 실행 기록 ${result.runs.toLocaleString("ko-KR")}건`,
      });
      onPurged();
    } catch (e) {
      setMessage({ ok: false, text: e instanceof ApiClientError ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card px-3 py-2 text-xs">
      <span className="font-medium">기록 정리</span>
      <Select aria-label="삭제 대상" className="h-8 w-auto text-xs" value={target} onChange={(e) => setTarget(e.target.value as LogPurgeInput["target"])}>
        {Object.entries(TARGET_LABELS).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </Select>
      <Select aria-label="삭제 범위" className="h-8 w-auto text-xs" value={range} onChange={(e) => setRange(e.target.value)}>
        {RANGES.map((r) => (
          <option key={r.value} value={r.value}>
            {r.label}
          </option>
        ))}
      </Select>
      <Button size="sm" variant="destructive" disabled={busy} onClick={() => void purge()}>
        <Trash2 aria-hidden />
        삭제
      </Button>
      {message && <span className={message.ok ? "text-success" : "text-destructive"}>{message.text}</span>}
    </div>
  );
}
