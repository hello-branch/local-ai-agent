"use client";

/**
 * CollectionForm – 새 컬렉션 만들기 폼 (React Hook Form + Zod)
 * =============================================================================
 * 서버와 같은 검증 스키마(createCollectionSchema)를 써서, 이름 누락·길이 초과를 입력 즉시 알려 준다.
 * 같은 이름의 컬렉션이 이미 있으면 서버가 CONFLICT로 거부하고, 스토어의 오류 메시지로 표시된다.
 * [Phase 3] 다중 사용자 모드의 관리자는 "공유 컬렉션"으로 만들 수 있다(읽기 권한은 만든 뒤 지정).
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { Plus } from "lucide-react";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { useCurrentUser } from "@/components/auth/current-user";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/form-controls";
import { createCollectionSchema } from "@/shared/schemas/document";
import { useDocumentsStore } from "@/stores/documents-store";

type FormInput = z.input<typeof createCollectionSchema>;
type FormOutput = z.output<typeof createCollectionSchema>;

export function CollectionForm() {
  const createCollection = useDocumentsStore((state) => state.createCollection);
  const { user, mode } = useCurrentUser();
  const canShare = mode === "multi" && user.role === "admin";
  const form = useForm<FormInput, unknown, FormOutput>({
    resolver: zodResolver(createCollectionSchema),
    defaultValues: { name: "", description: "", shared: false },
  });
  const { errors, isSubmitting } = form.formState;

  const onSubmit = async (values: FormOutput) => {
    if (await createCollection(values)) form.reset();
  };

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-2" noValidate>
      <div className="space-y-1">
        <Label htmlFor="collection-name">새 컬렉션 이름</Label>
        <Input id="collection-name" placeholder="예: 인사 규정" aria-invalid={Boolean(errors.name)} {...form.register("name")} />
        {errors.name && <p className="text-[11px] text-destructive">{errors.name.message}</p>}
      </div>
      <div className="space-y-1">
        <Label htmlFor="collection-description">설명 (선택)</Label>
        <Input id="collection-description" placeholder="예: 취업규칙, 복무 규정" {...form.register("description")} />
        {errors.description && <p className="text-[11px] text-destructive">{errors.description.message}</p>}
      </div>
      {canShare && (
        <label className="flex items-center gap-1.5 text-xs">
          <input type="checkbox" {...form.register("shared")} />
          공유 컬렉션 (기본: 모든 사용자 읽기, 만든 뒤 대상 지정 가능)
        </label>
      )}
      <Button type="submit" size="sm" disabled={isSubmitting} className="w-full">
        <Plus aria-hidden />
        컬렉션 만들기
      </Button>
    </form>
  );
}
