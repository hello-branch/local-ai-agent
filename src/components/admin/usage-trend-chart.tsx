"use client";

/**
 * UsageTrendChart – 최근 7일 일별 토큰 사용 추이 (웹 / IDE 누적 막대) – [Phase 4]
 * =============================================================================
 * 차트 라이브러리 없이 HTML 막대로 그린다(폐쇄망 반입 의존성 최소화).
 *   - 날짜별 막대 1개 = 웹(아래) + IDE(위) 누적. 두 구간 사이에 2px 간격, 윗끝만 둥글게
 *   - 범례 항상 표시 + 마우스를 올리면 날짜별 수치 툴팁 (키보드 초점에서도 표시)
 *   - 색만으로 구분하지 않도록 [표로 보기]에서 같은 수치를 표로 제공
 *   - 색상 토큰 --chart-1/--chart-2 는 라이트·다크 각각 색각이상 구분을 검증한 값
 */
import { useState } from "react";
import { formatNumber } from "@/lib/utils";

export interface DailyUsage {
  date: string;
  webRuns: number;
  webTokens: number;
  ideRequests: number;
  ideTokens: number;
  evalRuns: number;
}

/** 최근 7일(오늘 포함) 날짜 목록 – 기록이 없는 날도 0으로 보이게 */
function lastSevenDays(): string[] {
  const days: string[] = [];
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date(Date.now() - i * 86_400_000);
    days.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
  }
  return days;
}

/** 축 눈금용 짧은 숫자 (12,300 → 1.2만) */
function shortNumber(n: number): string {
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1)}억`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(n >= 100_000 ? 0 : 1)}만`;
  return formatNumber(n);
}

export function UsageTrendChart({ data }: { data: DailyUsage[] }) {
  const [active, setActive] = useState<string | null>(null);
  const [showTable, setShowTable] = useState(false);
  const byDate = new Map(data.map((d) => [d.date, d]));
  const days = lastSevenDays().map(
    (date) => byDate.get(date) ?? { date, webRuns: 0, webTokens: 0, ideRequests: 0, ideTokens: 0, evalRuns: 0 },
  );
  const max = Math.max(1, ...days.map((d) => d.webTokens + d.ideTokens));
  const activeDay = days.find((d) => d.date === active) ?? null;

  return (
    <div className="space-y-3">
      {/* 범례 */}
      <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-chart-1" aria-hidden />웹 Agent
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-chart-2" aria-hidden />
          IDE (게이트웨이·가상 Agent)
        </span>
        <span className="ml-auto">최대 {shortNumber(max)} 토큰</span>
      </div>

      {/* 막대 */}
      <div className="relative">
        <div className="flex h-40 items-end gap-2 border-b border-border sm:gap-4" role="img" aria-label="최근 7일 일별 토큰 사용량 막대 차트">
          {days.map((d) => {
            const total = d.webTokens + d.ideTokens;
            const webPct = (d.webTokens / max) * 100;
            const idePct = (d.ideTokens / max) * 100;
            return (
              <button
                key={d.date}
                type="button"
                className="group flex h-full min-w-0 flex-1 flex-col justify-end outline-none"
                onMouseEnter={() => setActive(d.date)}
                onMouseLeave={() => setActive(null)}
                onFocus={() => setActive(d.date)}
                onBlur={() => setActive(null)}
                aria-label={`${d.date}: 웹 ${formatNumber(d.webTokens)}토큰, IDE ${formatNumber(d.ideTokens)}토큰`}
              >
                {/* 막대 영역보다 넓은 투명 영역이 마우스를 받는다. IDE 구간(위)만 윗끝을 둥글게 */}
                <div className="mx-auto flex w-full max-w-10 flex-col justify-end gap-[2px] group-focus-visible:ring-2 group-focus-visible:ring-ring">
                  {d.ideTokens > 0 && <div className="rounded-t-[4px] bg-chart-2" style={{ height: `${(idePct / 100) * 160}px` }} />}
                  {d.webTokens > 0 && (
                    <div className={d.ideTokens > 0 ? "bg-chart-1" : "rounded-t-[4px] bg-chart-1"} style={{ height: `${(webPct / 100) * 160}px` }} />
                  )}
                  {total === 0 && <div className="h-px" />}
                </div>
              </button>
            );
          })}
        </div>
        {/* 툴팁 */}
        {activeDay && (
          <div className="pointer-events-none absolute top-0 left-1/2 -translate-x-1/2 rounded-md border bg-card px-3 py-2 text-xs shadow-md">
            <p className="font-medium">{activeDay.date}</p>
            <p>
              웹: {formatNumber(activeDay.webTokens)} 토큰 · {formatNumber(activeDay.webRuns)}회
            </p>
            <p>
              IDE: {formatNumber(activeDay.ideTokens)} 토큰 · {formatNumber(activeDay.ideRequests)}회
            </p>
            {activeDay.evalRuns > 0 && <p className="text-muted-foreground">평가 문항 {activeDay.evalRuns}개 (합계 제외)</p>}
          </div>
        )}
        <div className="mt-1 flex gap-2 text-[11px] text-muted-foreground sm:gap-4">
          {days.map((d) => (
            <span key={d.date} className="min-w-0 flex-1 text-center">
              {d.date.slice(5).replace("-", "/")}
            </span>
          ))}
        </div>
      </div>

      <button type="button" className="text-xs text-primary underline-offset-2 hover:underline" onClick={() => setShowTable((v) => !v)}>
        {showTable ? "표 닫기" : "표로 보기"}
      </button>
      {showTable && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="py-1 pr-3 font-medium">날짜</th>
                <th className="py-1 pr-3 font-medium">웹 실행</th>
                <th className="py-1 pr-3 font-medium">웹 토큰</th>
                <th className="py-1 pr-3 font-medium">IDE 요청</th>
                <th className="py-1 pr-3 font-medium">IDE 토큰</th>
                <th className="py-1 font-medium">평가 문항</th>
              </tr>
            </thead>
            <tbody>
              {days.map((d) => (
                <tr key={d.date} className="border-t">
                  <td className="py-1 pr-3">{d.date}</td>
                  <td className="py-1 pr-3">{formatNumber(d.webRuns)}</td>
                  <td className="py-1 pr-3">{formatNumber(d.webTokens)}</td>
                  <td className="py-1 pr-3">{formatNumber(d.ideRequests)}</td>
                  <td className="py-1 pr-3">{formatNumber(d.ideTokens)}</td>
                  <td className="py-1">{formatNumber(d.evalRuns)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
