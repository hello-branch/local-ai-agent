"use client";

/**
 * useWorkspaceFolders – 작업 폴더 탐색 훅
 * =============================================================================
 * GET /api/workspace/folders?path=… 로 하위 폴더 목록을 불러오고,
 * POST 로 새 폴더를 만든다. 오류는 한국어 메시지로 돌려준다.
 */
import { useCallback, useState } from "react";
import { ApiClientError, fetchApi } from "@/lib/api-client";
import type { WorkspaceFolder, WorkspaceFolderListing } from "@/shared/schemas/workspace";

const errorText = (error: unknown) => (error instanceof ApiClientError ? error.message : String(error));

export function useWorkspaceFolders() {
  const [listing, setListing] = useState<WorkspaceFolderListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** 폴더 열기 (실패하면 오류 코드를 돌려준다) */
  const open = useCallback(async (path: string): Promise<ApiClientError["code"] | null> => {
    setLoading(true);
    try {
      const data = await fetchApi<WorkspaceFolderListing>(`/api/workspace/folders?path=${encodeURIComponent(path)}`);
      setListing(data);
      setError(null);
      return null;
    } catch (e) {
      setError(errorText(e));
      return e instanceof ApiClientError ? e.code : "INTERNAL_ERROR";
    } finally {
      setLoading(false);
    }
  }, []);

  /** 새 폴더 만들기 → 만든 폴더 (실패하면 null, 오류는 error에) */
  const create = useCallback(async (parent: string, name: string): Promise<WorkspaceFolder | null> => {
    try {
      const folder = await fetchApi<WorkspaceFolder>("/api/workspace/folders", {
        method: "POST",
        body: JSON.stringify({ parent, name }),
      });
      setError(null);
      return folder;
    } catch (e) {
      setError(errorText(e));
      return null;
    }
  }, []);

  return { listing, loading, error, open, create, setError };
}
