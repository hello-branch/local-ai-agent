"use client";

/**
 * useApiData – 화면용 API 조회 훅 – [Phase 3]
 * =============================================================================
 * 관리 화면처럼 "목록을 불러와 보여 주고, 변경 후 다시 불러오는" 패턴을 줄여 준다.
 *   const { data, error, loading, reload } = useApiData<UserInfo[]>("/api/admin/users");
 * intervalMs를 주면 그 간격으로 자동 갱신한다(평가 진행 상황 등).
 */
import { useCallback, useEffect, useState } from "react";
import { ApiClientError, fetchApi } from "./api-client";

export function useApiData<T>(url: string | null, intervalMs?: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(url));

  const reload = useCallback(async () => {
    if (!url) return;
    try {
      setData(await fetchApi<T>(url));
      setError(null);
    } catch (e) {
      setError(e instanceof ApiClientError ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [url]);

  useEffect(() => {
    void reload();
    if (!intervalMs) return;
    const timer = setInterval(() => void reload(), intervalMs);
    return () => clearInterval(timer);
  }, [reload, intervalMs]);

  return { data, error, loading, reload, setData };
}

/** 변경 요청 공통 처리: 실패 메시지를 돌려준다 (성공이면 null) */
export async function mutate(url: string, method: "POST" | "PUT" | "PATCH" | "DELETE", body?: unknown): Promise<string | null> {
  try {
    await fetchApi(url, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return null;
  } catch (e) {
    return e instanceof ApiClientError ? e.message : String(e);
  }
}
