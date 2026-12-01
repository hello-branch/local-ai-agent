"use client";

/**
 * ModelRegisterForm – 스캔한 GGUF 파일을 모델로 등록하는 폼 – [Phase 3]
 * =============================================================================
 * React Hook Form + Zod (서버와 같은 registerModelSchema)
 * - GGUF 헤더 정보와 반입 승인 목록(model-catalog.json)으로 값을 미리 채운다.
 * - 개발사·국가·베이스 모델·라이선스는 관리자가 반드시 확인한다(정책 검사 대상).
 * - 레이어 수·컨텍스트·양자화는 서버가 GGUF 헤더에서 다시 읽어 채운다.
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { Button } from "@/components/ui/button";
import { Input, Label, Select } from "@/components/ui/form-controls";
import { mutate } from "@/lib/use-api";
import { registerModelSchema, type ScannedModelFile } from "@/shared/schemas/admin";

type FormInput = z.input<typeof registerModelSchema>;
type FormOutput = z.output<typeof registerModelSchema>;

/** 파일 이름 → 모델 ID 제안 (영문 소문자·숫자·.-) */
const suggestId = (file: string) =>
  file
    .replace(/\.gguf$/i, "")
    .split("/")
    .pop()!
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "model";

export function ModelRegisterForm({ scanned, onDone }: { scanned: ScannedModelFile; onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const meta = scanned.metadata;
  const catalog = scanned.catalog ?? {};
  const form = useForm<FormInput, unknown, FormOutput>({
    resolver: zodResolver(registerModelSchema),
    defaultValues: {
      id: catalog.id ?? suggestId(scanned.file),
      displayName: catalog.displayName ?? meta?.name ?? scanned.file,
      kind: catalog.kind ?? (meta?.isEmbedding ? "embedding" : "chat"),
      file: scanned.file,
      vendor: catalog.vendor ?? "",
      vendorCountry: catalog.vendorCountry ?? "",
      baseModel: catalog.baseModel ?? meta?.baseModels[0] ?? "",
      license: catalog.license ?? meta?.license?.toLowerCase() ?? "",
      toolCallMode: catalog.toolCallMode ?? "native",
      embeddingQueryPrefix: catalog.embeddingQueryPrefix ?? "",
      embeddingDocumentPrefix: catalog.embeddingDocumentPrefix ?? "",
      enabled: true,
      ...(meta?.paramsB ? {} : { paramsB: catalog.paramsB ?? 0 }),
    },
  });
  const { errors, isSubmitting } = form.formState;
  const kind = form.watch("kind");

  const onSubmit = async (values: FormOutput) => {
    const message = await mutate("/api/admin/models", "POST", values);
    if (message) setError(message);
    else onDone();
  };

  /** 입력란 하나 */
  const field = (name: keyof FormInput, label: string, hint?: string) => (
    <div className="space-y-1">
      <Label htmlFor={`reg-${name}`}>{label}</Label>
      <Input id={`reg-${name}`} className="h-8" aria-invalid={Boolean(errors[name])} {...form.register(name)} />
      <p className={errors[name] ? "text-[11px] text-destructive" : "text-[11px] text-muted-foreground"}>{errors[name]?.message ?? hint ?? " "}</p>
    </div>
  );

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-3" noValidate>
      <div className="grid gap-x-3 gap-y-1 sm:grid-cols-2 lg:grid-cols-3">
        {field("id", "모델 ID", "영문 소문자·숫자·.-")}
        {field("displayName", "표시 이름")}
        <div className="space-y-1">
          <Label htmlFor="reg-kind">종류</Label>
          <Select id="reg-kind" className="h-8" {...form.register("kind")}>
            <option value="chat">채팅</option>
            <option value="embedding">임베딩</option>
            <option value="completion">자동완성(FIM)</option>
          </Select>
        </div>
        {field("vendor", "개발사", "예: Meta, Google, Kakao")}
        {field("vendorCountry", "개발사 국가 코드", "예: US, KR, FR (CN은 차단)")}
        {field("baseModel", "베이스 모델(계보)", "파생 모델이면 원본을 적습니다")}
        {field("license", "라이선스", "apache-2.0, mit, llama3.1, gemma …")}
        <div className="space-y-1">
          <Label htmlFor="reg-tool">Tool 호출 방식</Label>
          <Select id="reg-tool" className="h-8" {...form.register("toolCallMode")}>
            <option value="native">네이티브 (--jinja)</option>
            <option value="json_schema">JSON Schema 강제</option>
          </Select>
        </div>
        {!meta?.paramsB && (
          <div className="space-y-1">
            <Label htmlFor="reg-params">파라미터 수(B)</Label>
            <Input id="reg-params" className="h-8" type="number" step="0.1" {...form.register("paramsB", { valueAsNumber: true })} />
            <p className="text-[11px] text-destructive">{errors.paramsB?.message ?? " "}</p>
          </div>
        )}
        {kind === "embedding" && field("embeddingQueryPrefix", "검색어 지시문", "예: task: search result | query: ")}
        {kind === "embedding" && field("embeddingDocumentPrefix", "문서 지시문", "예: title: none | text: ")}
      </div>
      {error && <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
      <Button type="submit" size="sm" disabled={isSubmitting}>
        정책 검사 후 등록
      </Button>
    </form>
  );
}
