"use client";

/**
 * WorkspaceFolderDialog – 작업 폴더 선택 창
 * =============================================================================
 * 사용자 작업 폴더(경로 제한의 최상위) 안의 하위 폴더를 탐색해 이번 대화의 작업 폴더로 고른다.
 * 고른 폴더 밖의 파일은 Agent·플러그인이 읽거나 쓸 수 없다.
 *
 *   ┌ 작업 폴더 선택 ─────────────────────────── ✕ ┐
 *   │ 경로 제한: C:\…\data\workspace                │
 *   │ 작업 폴더 › 보고서 › 2026                      │
 *   │ 📁 1분기   📁 2분기 …        (클릭하면 들어감)  │
 *   │ [새 폴더 이름____] [만들기]                     │
 *   │ [전체 사용]               [취소] [이 폴더 선택] │
 *   └──────────────────────────────────────────────┘
 *
 * 반응형: 좁은 화면에서는 아래에서 올라오는 전체 폭 시트, 넓은 화면에서는 가운데 창.
 * 접근성: role="dialog", Esc로 닫기, 열릴 때 창에 포커스.
 */
import { ChevronRight, CornerLeftUp, Folder, FolderPlus, Loader2, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/form-controls";
import { folderNameSchema } from "@/shared/schemas/workspace";
import { useWorkspaceFolders } from "./use-workspace-folders";

interface WorkspaceFolderDialogProps {
  /** 지금 선택된 폴더 (""는 전체) */
  current: string;
  onSelect: (path: string) => void;
  onClose: () => void;
}

/** "보고서/2026" → [{ name: "보고서", path: "보고서" }, { name: "2026", path: "보고서/2026" }] */
function breadcrumbOf(path: string) {
  const parts = path ? path.split("/") : [];
  return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join("/") }));
}

export function WorkspaceFolderDialog({ current, onSelect, onClose }: WorkspaceFolderDialogProps) {
  const { listing, loading, error, open, create, setError } = useWorkspaceFolders();
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  // 처음 열 때: 지금 선택된 폴더부터 보여 주고, 없어졌으면 작업 폴더 전체로
  useEffect(() => {
    void (async () => {
      const code = await open(current);
      if (code === "NOT_FOUND" && current) await open("");
    })();
    panelRef.current?.focus();
  }, [current, open]);

  // Esc로 닫기
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const viewing = listing?.path ?? "";

  const submitNewFolder = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = folderNameSchema.safeParse(newName);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "폴더 이름이 올바르지 않습니다.");
      return;
    }
    setCreating(true);
    const folder = await create(viewing, parsed.data);
    setCreating(false);
    if (folder) {
      setNewName("");
      await open(folder.path);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="workspace-dialog-title"
        className="flex max-h-[85dvh] w-full flex-col rounded-t-xl border bg-background shadow-lg outline-none sm:max-w-lg sm:rounded-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 머리 */}
        <div className="flex items-start justify-between gap-2 border-b p-4">
          <div className="min-w-0 space-y-1">
            <h2 id="workspace-dialog-title" className="text-sm font-semibold">
              작업 폴더 선택
            </h2>
            <p className="text-xs text-muted-foreground">Agent와 플러그인은 선택한 폴더 안의 파일만 읽고 쓸 수 있습니다.</p>
            {listing && (
              <p className="text-xs text-muted-foreground">
                경로 제한: <code className="break-all rounded bg-muted px-1">{listing.rootDir}</code>
              </p>
            )}
          </div>
          <Button size="icon" variant="ghost" onClick={onClose} aria-label="닫기">
            <X aria-hidden />
          </Button>
        </div>

        {/* 현재 위치 (빵 부스러기) */}
        <nav aria-label="현재 폴더 위치" className="flex flex-wrap items-center gap-0.5 border-b px-4 py-2 text-xs">
          <button type="button" className="rounded px-1 py-0.5 font-medium hover:bg-muted" onClick={() => void open("")}>
            작업 폴더
          </button>
          {breadcrumbOf(viewing).map((crumb) => (
            <span key={crumb.path} className="flex items-center gap-0.5">
              <ChevronRight className="size-3 text-muted-foreground" aria-hidden />
              <button type="button" className="max-w-[10rem] truncate rounded px-1 py-0.5 hover:bg-muted" onClick={() => void open(crumb.path)}>
                {crumb.name}
              </button>
            </span>
          ))}
        </nav>

        {/* 하위 폴더 목록 */}
        <div className="min-h-40 flex-1 overflow-y-auto p-2">
          {loading && !listing ? (
            <p className="flex items-center gap-2 p-2 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              불러오는 중…
            </p>
          ) : (
            <ul className="space-y-0.5" aria-label="하위 폴더">
              {listing?.parent !== null && listing?.parent !== undefined && (
                <li>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                    onClick={() => void open(listing.parent ?? "")}
                  >
                    <CornerLeftUp className="size-4 text-muted-foreground" aria-hidden />
                    상위 폴더
                  </button>
                </li>
              )}
              {listing?.folders.map((folder) => (
                <li key={folder.path}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                    onClick={() => void open(folder.path)}
                  >
                    <Folder className="size-4 shrink-0 text-primary" aria-hidden />
                    <span className="truncate">{folder.name}</span>
                  </button>
                </li>
              ))}
              {listing && listing.folders.length === 0 && <li className="px-2 py-1.5 text-xs text-muted-foreground">하위 폴더가 없습니다.</li>}
            </ul>
          )}
          {listing && (
            <p className="px-2 pt-2 text-xs text-muted-foreground">
              이 폴더의 파일 {listing.fileCount.toLocaleString("ko-KR")}개
              {listing.truncated && " · 폴더가 많아 일부만 표시했습니다"}
            </p>
          )}
        </div>

        {/* 새 폴더 */}
        <form onSubmit={(e) => void submitNewFolder(e)} className="flex gap-2 border-t px-4 py-3">
          <Input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="새 폴더 이름"
            aria-label="새 폴더 이름"
            maxLength={100}
            className="h-8 text-xs"
          />
          <Button type="submit" size="sm" variant="outline" disabled={!newName.trim() || creating}>
            {creating ? <Loader2 className="animate-spin" aria-hidden /> : <FolderPlus aria-hidden />}
            만들기
          </Button>
        </form>

        {error && (
          <p role="alert" className="px-4 pb-2 text-xs text-destructive">
            {error}
          </p>
        )}

        {/* 선택 버튼 */}
        <div className="flex flex-wrap items-center gap-2 border-t p-4">
          <Button size="sm" variant="ghost" onClick={() => onSelect("")}>
            작업 폴더 전체 사용
          </Button>
          <div className="ml-auto flex gap-2">
            <Button size="sm" variant="outline" onClick={onClose}>
              취소
            </Button>
            <Button size="sm" onClick={() => onSelect(viewing)} disabled={!listing}>
              {viewing ? "이 폴더 선택" : "전체 선택"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
