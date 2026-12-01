"use client";

/**
 * ModelsPanel – 등록 모델 목록과 정책 검사 결과
 * =============================================================================
 * config/models.jsonc에 등록된 모델마다
 *   - 정책 통과 여부 (중국 모델·라이선스) – 위반이면 사유 표시
 *   - GGUF 파일 존재 여부와 크기
 *   - 빠른/품질 모드 지정 여부, 현재 로드 여부
 * 를 보여 준다. 모델 추가·삭제 화면은 Phase 3에서 제공한다.
 */
import { Badge } from "@/components/ui/badge";
import { formatBytes } from "@/lib/utils";
import { useRuntimeStore } from "@/stores/runtime-store";

export function ModelsPanel() {
  const { models, config, status } = useRuntimeStore();

  if (models.length === 0) {
    return <p className="text-xs text-muted-foreground">등록된 모델이 없습니다. config/models.jsonc를 확인하세요.</p>;
  }

  return (
    <ul className="space-y-2">
      {models.map((model) => {
        const loaded = status?.modelId === model.id && status.state === "ready";
        const roles = [
          model.id === config?.llm.fastModelId ? "빠른 모드" : null,
          model.id === config?.llm.qualityModelId ? "품질 모드" : null,
        ].filter(Boolean);

        return (
          <li key={model.id} className="rounded-md border p-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-foreground">{model.displayName}</span>
              {loaded && <Badge variant="success">로드됨</Badge>}
              {roles.map((role) => (
                <Badge key={role} variant="secondary">
                  {role}
                </Badge>
              ))}
            </div>
            <div className="mt-1 text-muted-foreground">
              {model.vendor}({model.vendorCountry}) · {model.license} · {model.toolCallMode === "native" ? "네이티브 Tool" : "JSON Tool"}
              {model.fileSizeBytes !== null && ` · ${formatBytes(model.fileSizeBytes)}`}
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1">
              {model.policyPassed ? <Badge variant="success">정책 통과</Badge> : <Badge variant="destructive">정책 위반</Badge>}
              {model.fileExists ? <Badge variant="outline">파일 있음</Badge> : <Badge variant="warning">파일 없음</Badge>}
              {!model.enabled && <Badge variant="secondary">비활성</Badge>}
            </div>
            {!model.policyPassed && (
              <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-destructive">
                {model.policyViolations.map((violation) => (
                  <li key={violation}>{violation}</li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}
