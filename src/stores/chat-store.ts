/**
 * 채팅 상태 스토어 (Zustand)
 * =============================================================================
 * 화면의 대화 목록, 실행 상태, 업무 모드, 실행 제한값을 관리한다.
 *
 * 대화 1턴의 흐름
 *   send(질문) → 사용자 턴 + 빈 assistant 턴 추가 → /api/agent/run 스트림 수신
 *   → 이벤트마다 assistant 턴 갱신 (생성 중 텍스트, Tool 카드, 승인 요청, 경고, 통계)
 *   → run_finished에서 최종 답변·출처·종료 사유 확정
 *
 * [Phase 2]
 *   - sessionId: 탭마다 한 번 만드는 ID. "이 세션 동안 허용" 승인의 범위가 된다.
 *   - 승인 요청: approval_required 이벤트를 턴에 쌓고, 사용자가 버튼을 누르면 respondApproval()로 결정을 보낸다.
 *   - 문서 모드: 검색할 컬렉션(collectionIds)을 함께 보낸다.
 *
 * [작업 폴더 선택]
 *   - workDir: 이번 대화에서 쓸 하위 작업 폴더(작업 폴더 기준 상대 경로, ""는 전체).
 *     서버는 이 폴더 안으로 모든 Tool·플러그인의 경로를 제한한다.
 *   - 마지막 선택은 브라우저(localStorage)에 기억한다. 읽기·쓰기 실패는 무시한다(사생활 보호 모드 등).
 *
 * 대화는 서버에 저장하지 않는다. 다음 질문을 보낼 때 이전 대화(질문 + 최종 답변)를 함께 보내 맥락을 유지한다.
 */
import { create } from "zustand";
import { fetchApi, streamAgentRun } from "@/lib/api-client";
import type { AgentMode, ConversationMessage } from "@/shared/schemas/agent";
import type { RunLimitsOverride } from "@/shared/schemas/config";
import type {
  AgentEvent,
  ApprovalDecision,
  ApprovalRequestView,
  Citation,
  RunStats,
  StopReason,
} from "@/shared/types/agent-events";

/** 화면에 표시할 Tool 호출 1건 */
export interface ToolCallView {
  callId: string;
  name: string;
  arguments: unknown;
  status: "running" | "ok" | "error";
  output?: string;
  durationMs?: number;
}

/** 화면에 표시할 승인 요청 1건 */
export interface ApprovalView extends ApprovalRequestView {
  /** 결정 전이면 null */
  decision: ApprovalDecision | null;
  /** 결정 전송 중 */
  submitting: boolean;
}

export interface UserTurn {
  id: string;
  role: "user";
  text: string;
  mode: AgentMode;
}

export interface AssistantTurn {
  id: string;
  role: "assistant";
  status: "running" | "done";
  /** 생성 중인 텍스트 (스트리밍) */
  liveText: string;
  /** 확정된 최종 답변 */
  finalAnswer: string;
  toolCalls: ToolCallView[];
  approvals: ApprovalView[];
  warnings: string[];
  citations: Citation[];
  modelName?: string;
  iteration: number;
  /** 대기열 순번 (대기 중이 아니면 null) */
  queuePosition: number | null;
  stats?: RunStats;
  stopReason?: StopReason;
  summarized?: boolean;
  errorMessage?: string;
}

export type ChatTurn = UserTurn | AssistantTurn;

interface ChatState {
  turns: ChatTurn[];
  mode: AgentMode;
  /** 이번 세션에 적용할 실행 제한 (비어 있으면 서버 설정값 사용) */
  limits: RunLimitsOverride;
  /** 문서 모드에서 검색할 컬렉션 (비어 있으면 전체) */
  collectionIds: string[];
  /** 탭 단위 채팅 세션 ID */
  sessionId: string;
  /** 선택한 하위 작업 폴더 (""는 작업 폴더 전체) */
  workDir: string;
  isRunning: boolean;
  /** 진행 중 실행의 중단 컨트롤러 */
  abortController: AbortController | null;

  setMode: (mode: AgentMode) => void;
  setLimits: (limits: RunLimitsOverride) => void;
  setCollectionIds: (ids: string[]) => void;
  setWorkDir: (workDir: string) => void;
  /** 브라우저에 기억한 작업 폴더 불러오기 (클라이언트에서 처음 한 번) */
  hydrateWorkDir: () => void;
  send: (text: string) => Promise<void>;
  respondApproval: (approvalId: string, decision: "approve" | "approve_session" | "deny") => Promise<void>;
  stop: () => void;
  clear: () => void;
}

/** 작업 폴더 선택을 기억하는 localStorage 키 */
const WORK_DIR_STORAGE_KEY = "laa.chat.workDir";

/** localStorage 읽기 (실패하면 null) */
function loadStoredWorkDir(): string | null {
  try {
    return window.localStorage.getItem(WORK_DIR_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** localStorage 쓰기 (실패는 무시) */
function storeWorkDir(workDir: string): void {
  try {
    if (workDir) window.localStorage.setItem(WORK_DIR_STORAGE_KEY, workDir);
    else window.localStorage.removeItem(WORK_DIR_STORAGE_KEY);
  } catch {
    // 저장소를 쓸 수 없는 환경 – 이번 탭에서만 유지
  }
}

/** 고유 ID (브라우저 crypto API) */
const newId = () => crypto.randomUUID();

/** 코드 블록(```…```)·인라인 코드(`…`) – 인용 번호 제거에서 제외할 부분 */
const CODE_SEGMENT = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/;
/** 인용 번호 [1], [1, 3] (앞 공백 포함). 마크다운 링크 [1](…)는 제외 */
const CITATION_MARKER = /[ \t]*\[\d+(?:\s*,\s*\d+)*\](?!\()/g;

/**
 * 이전 답변에서 인용 번호를 지운다.
 * 인용 번호는 실행마다 새로 매겨지므로, 이전 답변의 [2]를 그대로 보내면 모델이 그 문장을 다시 쓸 때
 * 이번 실행의 [2](다른 문서)로 검증을 통과해 엉뚱한 출처에 연결된다. 코드 안의 배열 인덱스 등은 건드리지 않는다.
 */
export function stripCitationMarkers(text: string): string {
  return text
    .split(CODE_SEGMENT)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(CITATION_MARKER, "")))
    .join("");
}

/** 서버로 보낼 대화 기록: 사용자 질문과 완료된 최종 답변만 (답변의 인용 번호는 제거) */
export function toConversation(turns: ChatTurn[]): ConversationMessage[] {
  return turns.flatMap<ConversationMessage>((turn) => {
    if (turn.role === "user") return [{ role: "user", content: turn.text }];
    const answer = stripCitationMarkers(turn.finalAnswer).trim();
    return answer ? [{ role: "assistant", content: answer }] : [];
  });
}

/** 이벤트 1건을 assistant 턴에 반영 (불변 업데이트) */
function applyEvent(turn: AssistantTurn, event: AgentEvent): AssistantTurn {
  switch (event.type) {
    case "run_started":
      return { ...turn, modelName: event.modelName };
    case "iteration_started":
      return { ...turn, iteration: event.iteration, queuePosition: null };
    case "queued":
      return { ...turn, queuePosition: event.position };
    case "assistant_delta":
      return { ...turn, liveText: turn.liveText + event.text, queuePosition: null };
    case "tool_call":
      return {
        ...turn,
        toolCalls: [...turn.toolCalls, { callId: event.callId, name: event.name, arguments: event.arguments, status: "running" }],
      };
    case "tool_result":
      return {
        ...turn,
        toolCalls: turn.toolCalls.map((call) =>
          call.callId === event.callId
            ? { ...call, status: event.ok ? "ok" : "error", output: event.output, durationMs: event.durationMs }
            : call,
        ),
      };
    case "approval_required":
      return { ...turn, approvals: [...turn.approvals, { ...event.request, decision: null, submitting: false }] };
    case "approval_resolved":
      return {
        ...turn,
        approvals: turn.approvals.map((a) =>
          a.approvalId === event.approvalId ? { ...a, decision: event.decision, submitting: false } : a,
        ),
      };
    case "warning":
      return { ...turn, warnings: [...turn.warnings, event.message] };
    case "stats":
      return { ...turn, stats: event.stats };
    case "run_finished":
      return {
        ...turn,
        status: "done",
        finalAnswer: event.finalAnswer,
        stopReason: event.stopReason,
        summarized: event.summarized,
        stats: event.stats,
        citations: event.citations,
        queuePosition: null,
        ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
        // 실행 중이던 Tool 카드가 남아 있으면(중지 등) 오류로 표시
        toolCalls: turn.toolCalls.map((call) => (call.status === "running" ? { ...call, status: "error" } : call)),
        // 결정되지 않은 승인 요청은 실행 종료로 무효
        approvals: turn.approvals.map((a) => (a.decision === null ? { ...a, decision: "deny" } : a)),
      };
  }
}

export const useChatStore = create<ChatState>((set, get) => {
  /** 특정 assistant 턴만 갱신 */
  const updateAssistant = (id: string, update: (turn: AssistantTurn) => AssistantTurn) =>
    set((state) => ({
      turns: state.turns.map((turn) => (turn.id === id && turn.role === "assistant" ? update(turn) : turn)),
    }));

  /** 승인 요청이 들어 있는 턴 찾기 */
  const findApprovalTurn = (approvalId: string) =>
    get().turns.find(
      (turn): turn is AssistantTurn => turn.role === "assistant" && turn.approvals.some((a) => a.approvalId === approvalId),
    );

  return {
    turns: [],
    mode: "general",
    limits: {},
    collectionIds: [],
    // 서버 렌더링 중에는 crypto가 없을 수 있어 브라우저에서만 생성
    sessionId: typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : "00000000-0000-4000-8000-000000000000",
    isRunning: false,
    abortController: null,
    workDir: "",

    setMode: (mode) => set({ mode }),
    setLimits: (limits) => set({ limits }),
    setCollectionIds: (collectionIds) => set({ collectionIds }),
    setWorkDir: (workDir) => {
      set({ workDir });
      storeWorkDir(workDir);
    },
    hydrateWorkDir: () => {
      const stored = loadStoredWorkDir();
      if (stored) set({ workDir: stored });
    },

    send: async (text) => {
      const question = text.trim();
      if (!question || get().isRunning) return;

      const { mode, limits, turns, sessionId, collectionIds, workDir } = get();
      const userTurn: UserTurn = { id: newId(), role: "user", text: question, mode };
      const assistantTurn: AssistantTurn = {
        id: newId(),
        role: "assistant",
        status: "running",
        liveText: "",
        finalAnswer: "",
        toolCalls: [],
        approvals: [],
        warnings: [],
        citations: [],
        iteration: 0,
        queuePosition: null,
      };
      const abortController = new AbortController();
      set({ turns: [...turns, userTurn, assistantTurn], isRunning: true, abortController });

      let finished = false;
      try {
        await streamAgentRun(
          {
            messages: [...toConversation(turns), { role: "user", content: question }],
            mode,
            sessionId,
            ...(Object.keys(limits).length > 0 ? { limits } : {}),
            ...(mode === "docs" && collectionIds.length > 0 ? { collectionIds } : {}),
            ...(workDir ? { workDir } : {}),
          },
          abortController.signal,
          (event) => {
            if (event.type === "run_finished") finished = true;
            updateAssistant(assistantTurn.id, (turn) => applyEvent(turn, event));
          },
        );
      } catch (error) {
        updateAssistant(assistantTurn.id, (turn) => ({
          ...turn,
          status: "done",
          stopReason: "error",
          errorMessage: (error as Error).message,
        }));
        finished = true;
      } finally {
        // 중지 버튼으로 끊긴 경우 서버의 run_finished를 받지 못하므로 화면에서 직접 마무리한다.
        if (!finished) {
          updateAssistant(assistantTurn.id, (turn) => ({
            ...turn,
            status: "done",
            stopReason: "cancelled",
            finalAnswer: turn.liveText,
            toolCalls: turn.toolCalls.map((call) => (call.status === "running" ? { ...call, status: "error" } : call)),
            approvals: turn.approvals.map((a) => (a.decision === null ? { ...a, decision: "deny" } : a)),
          }));
        }
        set({ isRunning: false, abortController: null });
      }
    },

    respondApproval: async (approvalId, decision) => {
      const turn = findApprovalTurn(approvalId);
      if (!turn) return;
      const mark = (submitting: boolean) =>
        updateAssistant(turn.id, (t) => ({
          ...t,
          approvals: t.approvals.map((a) => (a.approvalId === approvalId ? { ...a, submitting } : a)),
        }));
      mark(true);
      try {
        await fetchApi("/api/agent/approvals", { method: "POST", body: JSON.stringify({ approvalId, decision }) });
        // 결과는 서버의 approval_resolved 이벤트로 반영된다.
      } catch (error) {
        mark(false);
        updateAssistant(turn.id, (t) => ({ ...t, warnings: [...t.warnings, `승인 전송 실패: ${(error as Error).message}`] }));
      }
    },

    stop: () => {
      get().abortController?.abort();
    },

    clear: () => {
      get().abortController?.abort();
      set({ turns: [], isRunning: false, abortController: null });
    },
  };
});
