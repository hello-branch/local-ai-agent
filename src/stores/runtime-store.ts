/**
 * 런타임·설정·모델 상태 스토어 (Zustand)
 * =============================================================================
 * 화면 상단 상태바와 오른쪽 설정 패널이 함께 쓰는 서버 상태.
 *   - status : llama-server 상태 (3초 간격 조회, 시작 중에는 1초 간격)
 *   - config : 설정 요약 (실행 제한 최대치 등)
 *   - models : 등록 모델 목록 + 정책 검사 결과
 */
import { create } from "zustand";
import { ApiClientError, fetchApi } from "@/lib/api-client";
import type { LlmMode } from "@/shared/schemas/config";
import type { ModelInfo } from "@/shared/schemas/model";
import type { ConfigSummary } from "@/shared/types/config-summary";
import type { RuntimeStatus } from "@/shared/types/runtime";

interface RuntimeStoreState {
  status: RuntimeStatus | null;
  config: ConfigSummary | null;
  models: ModelInfo[];
  /** 서버 조회·제어 오류 메시지 */
  error: string | null;
  /** 시작/종료 요청 처리 중 */
  busy: boolean;

  refreshStatus: () => Promise<void>;
  loadConfigAndModels: () => Promise<void>;
  start: (mode: LlmMode) => Promise<void>;
  stop: () => Promise<void>;
}

/** 오류 객체 → 화면 메시지 */
const toMessage = (error: unknown) =>
  error instanceof ApiClientError ? error.message : `알 수 없는 오류: ${String(error)}`;

export const useRuntimeStore = create<RuntimeStoreState>((set) => ({
  status: null,
  config: null,
  models: [],
  error: null,
  busy: false,

  refreshStatus: async () => {
    try {
      const status = await fetchApi<RuntimeStatus>("/api/runtime");
      set({ status, error: null });
    } catch (error) {
      set({ error: toMessage(error) });
    }
  },

  loadConfigAndModels: async () => {
    try {
      const [config, models] = await Promise.all([
        fetchApi<ConfigSummary>("/api/config"),
        fetchApi<ModelInfo[]>("/api/models"),
      ]);
      set({ config, models, error: null });
    } catch (error) {
      set({ error: toMessage(error) });
    }
  },

  start: async (mode) => {
    set({ busy: true, error: null });
    try {
      const status = await fetchApi<RuntimeStatus>("/api/runtime", {
        method: "POST",
        body: JSON.stringify({ action: "start", mode }),
      });
      set({ status });
    } catch (error) {
      set({ error: toMessage(error) });
    } finally {
      set({ busy: false });
    }
  },

  stop: async () => {
    set({ busy: true, error: null });
    try {
      const status = await fetchApi<RuntimeStatus>("/api/runtime", {
        method: "POST",
        body: JSON.stringify({ action: "stop" }),
      });
      set({ status });
    } catch (error) {
      set({ error: toMessage(error) });
    } finally {
      set({ busy: false });
    }
  },
}));
