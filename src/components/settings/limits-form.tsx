"use client";

/**
 * LimitsForm – 실행 제한(반복 횟수·토큰·시간 상한) 설정 폼
 * =============================================================================
 * React Hook Form + Zod.
 * - 각 입력의 최대값 = 서버 설정 파일의 값(정책 최대치). 그보다 크게는 입력할 수 없다.
 * - [적용]하면 이후 질문부터 이 값이 요청에 함께 전송되고, 서버는 다시 한 번 설정값 이하로 자른다(이중 검사).
 * - [기본값]은 서버 설정값으로 되돌린다.
 * - 값은 브라우저 메모리에만 있어 새로고침하면 기본값으로 돌아간다.
 * [Phase 3]
 * - 관리자가 잠근 항목(locked)은 입력할 수 없고 항상 정책값이 쓰인다.
 * - [내 기본값으로 저장]: 정책보다 낮은 값을 계정에 저장해 다음 로그인·IDE 요청에도 적용한다(PUT /api/me/settings).
 * - 시작값 = 정책 최대치 ← 내 기본값 ← 이번 세션 값 순으로 덮어쓴 값
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/form-controls";
import { mutate } from "@/lib/use-api";
import type { LimitKey } from "@/shared/schemas/admin";
import type { RunLimitsOverride } from "@/shared/schemas/config";
import type { ConfigSummary } from "@/shared/types/config-summary";
import { useChatStore } from "@/stores/chat-store";

type LimitMax = ConfigSummary["limits"];

/** 서버 설정값을 최대치로 하는 검증 스키마 생성 */
function buildSchema(max: LimitMax) {
  const intField = (min: number, upper: number) =>
    z
      .number({ error: "숫자를 입력하세요." })
      .int("정수를 입력하세요.")
      .min(min, `${min} 이상이어야 합니다.`)
      .max(upper, `설정 최대치 ${upper.toLocaleString("ko-KR")} 이하여야 합니다.`);

  return z.object({
    maxIterations: intField(1, max.maxIterations),
    maxTotalToolCalls: intField(1, max.maxTotalToolCalls),
    maxTokensPerResponse: intField(64, max.maxTokensPerResponse),
    maxGeneratedTokens: intField(500, max.maxGeneratedTokens),
    maxTotalTokens: intField(1_000, max.maxTotalTokens),
    maxWallTimeSec: intField(10, max.maxWallTimeSec),
    temperature: z.number({ error: "숫자를 입력하세요." }).min(0, "0 이상").max(2, "2 이하"),
  });
}
type LimitsValues = z.infer<ReturnType<typeof buildSchema>>;

/** 입력 항목 정의 (라벨·설명·단위) */
const FIELDS: { name: keyof LimitsValues; label: string; hint: string; step?: string }[] = [
  { name: "maxIterations", label: "최대 반복 횟수", hint: "LLM 호출 → Tool 실행 단계 수" },
  { name: "maxTotalToolCalls", label: "최대 Tool 호출 수", hint: "실행 1건 전체" },
  { name: "maxTokensPerResponse", label: "응답당 최대 토큰", hint: "LLM 응답 1회 생성량" },
  { name: "maxGeneratedTokens", label: "최대 생성 토큰", hint: "실행 1건 생성량 합계" },
  { name: "maxTotalTokens", label: "최대 누적 토큰", hint: "매 호출 입력+출력 합계" },
  { name: "maxWallTimeSec", label: "최대 실행 시간(초)", hint: "대기열 대기 시간 제외" },
  { name: "temperature", label: "Temperature", hint: "낮을수록 일관된 Tool 선택", step: "0.1" },
];

interface LimitsFormProps {
  /** 정책 최대치 (설정 파일 + 관리자 정책) */
  max: LimitMax;
  /** [Phase 3] 관리자가 잠근 항목 */
  locked?: LimitKey[];
  /** [Phase 3] 계정에 저장된 내 기본값 */
  userSettings?: RunLimitsOverride;
  /** [Phase 3] 내 기본값을 저장한 뒤 호출 (설정 요약 다시 조회) */
  onSavedDefaults?: () => void;
}

export function LimitsForm({ max, locked = [], userSettings = {}, onSavedDefaults }: LimitsFormProps) {
  const { limits, setLimits, isRunning } = useChatStore();
  const schema = useMemo(() => buildSchema(max), [max]);
  const [saveMessage, setSaveMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const isLocked = (name: keyof LimitsValues) => (locked as string[]).includes(name);

  /** 기준값 = 정책 최대치 위에 내 기본값 (잠긴 항목은 정책값 유지) */
  const base: LimitsValues = useMemo(() => {
    const mine = Object.fromEntries(Object.entries(userSettings).filter(([key]) => !(locked as string[]).includes(key)));
    return { ...max, ...mine } as LimitsValues;
  }, [max, userSettings, locked]);

  /** 현재 적용값 = 기준값 위에 세션 덮어쓰기 값 */
  const current: LimitsValues = useMemo(() => ({ ...base, ...limits }) as LimitsValues, [base, limits]);

  const form = useForm<LimitsValues>({
    resolver: zodResolver(schema),
    defaultValues: current,
    mode: "onChange",
  });

  // 서버 설정이 바뀌면(설정 파일 수정 후 새로 조회) 폼도 맞춘다.
  useEffect(() => {
    form.reset(current);
  }, [current, form]);

  const onSubmit = (values: LimitsValues) => {
    // 기준값과 같은 항목·잠긴 항목은 보내지 않는다. (설정·내 기본값 변경 시 자동으로 따라가도록)
    const changed = Object.fromEntries(
      Object.entries(values).filter(([key, value]) => !isLocked(key as keyof LimitsValues) && base[key as keyof LimitsValues] !== value),
    );
    setLimits(changed);
  };

  /** [Phase 3] 지금 입력값 중 정책 최대치와 다른 항목을 내 기본값으로 저장 */
  const saveDefaults = form.handleSubmit(async (values) => {
    const mine = Object.fromEntries(
      Object.entries(values).filter(([key, value]) => !isLocked(key as keyof LimitsValues) && max[key as keyof LimitMax] !== value),
    );
    const error = await mutate("/api/me/settings", "PUT", mine);
    setSaveMessage(error ? { ok: false, text: error } : { ok: true, text: "내 기본값을 저장했습니다." });
    if (!error) {
      setLimits({});
      onSavedDefaults?.();
    }
  });

  const { errors, isDirty } = form.formState;

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-3" noValidate>
      <div className="grid grid-cols-2 gap-x-3 gap-y-2.5">
        {FIELDS.map((field) => (
          <div key={field.name} className="space-y-1">
            <Label htmlFor={`limit-${field.name}`}>{field.label}</Label>
            <Input
              id={`limit-${field.name}`}
              type="number"
              inputMode="decimal"
              step={field.step ?? "1"}
              className="h-8"
              disabled={isRunning || isLocked(field.name)}
              title={isLocked(field.name) ? "관리자가 잠근 항목입니다" : undefined}
              aria-invalid={Boolean(errors[field.name])}
              {...form.register(field.name, { valueAsNumber: true })}
            />
            <p className={errors[field.name] ? "text-[11px] text-destructive" : "text-[11px] text-muted-foreground"}>
              {errors[field.name]?.message ?? (isLocked(field.name) ? "🔒 관리자 잠금" : field.hint)}
            </p>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={isRunning || !isDirty}>
          적용
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={isRunning}
          onClick={() => {
            setLimits({});
            form.reset(base);
          }}
        >
          기본값
        </Button>
        <Button size="sm" variant="outline" disabled={isRunning} onClick={() => void saveDefaults()}>
          내 기본값으로 저장
        </Button>
      </div>
      {saveMessage && <p className={saveMessage.ok ? "text-[11px] text-success" : "text-[11px] text-destructive"}>{saveMessage.text}</p>}
      {Object.keys(limits).length > 0 && (
        <p className="text-[11px] text-primary">이번 세션에 낮춘 값이 적용 중입니다: {Object.keys(limits).length}개 항목</p>
      )}
    </form>
  );
}
