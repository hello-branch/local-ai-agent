"use client";

/**
 * UploadZone – 문서 업로드 (끌어다 놓기 + 파일 선택)
 * =============================================================================
 * 여러 파일을 한 번에 올릴 수 있다. 서버는 파일마다 결과를 돌려주며,
 * 실패한 파일(중복·형식·크기)은 이유와 함께 아래에 표시한다.
 * HWP(바이너리)는 지원하지 않으므로 HWPX로 저장해 올리도록 안내한다.
 */
import { LoaderCircle, Upload } from "lucide-react";
import { useRef, useState, type DragEvent } from "react";
import { cn } from "@/lib/utils";
import { SUPPORTED_DOCUMENT_EXTENSIONS } from "@/shared/schemas/document";
import { useDocumentsStore } from "@/stores/documents-store";

export function UploadZone({ disabled }: { disabled: boolean }) {
  const { upload, uploading, lastUpload } = useDocumentsStore();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const handleFiles = (list: FileList | null) => {
    if (!list || list.length === 0 || disabled) return;
    void upload([...list]);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    handleFiles(event.dataTransfer.files);
  };

  const failures = lastUpload.filter((r) => !r.ok);

  return (
    <div className="space-y-2">
      <div
        role="button"
        tabIndex={0}
        aria-disabled={disabled}
        onClick={() => !disabled && inputRef.current?.click()}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && !disabled && inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cn(
          "flex cursor-pointer flex-col items-center gap-1 rounded-lg border-2 border-dashed p-5 text-center text-sm transition-colors",
          dragging ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50",
          disabled && "cursor-not-allowed opacity-50",
        )}
      >
        {uploading ? <LoaderCircle className="size-6 animate-spin text-primary" aria-hidden /> : <Upload className="size-6 text-primary" aria-hidden />}
        <span className="font-medium">{uploading ? "올리는 중…" : "파일을 끌어다 놓거나 눌러서 선택"}</span>
        <span className="text-xs text-muted-foreground">PDF(스캔 포함), DOCX, XLSX, PPTX, HWPX, 이미지, 텍스트·코드 · HWP는 HWPX로 저장 후 업로드</span>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          accept={SUPPORTED_DOCUMENT_EXTENSIONS.join(",")}
          onChange={(e) => {
            handleFiles(e.target.files);
            e.target.value = ""; // 같은 파일을 다시 고를 수 있도록 초기화
          }}
        />
      </div>
      {failures.length > 0 && (
        <ul className="space-y-0.5 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {failures.map((f) => (
            <li key={f.fileName}>
              {f.fileName}: {!f.ok && f.error}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
