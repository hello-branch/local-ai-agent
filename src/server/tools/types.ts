/**
 * Tool 공통 타입 (설계서 §8.2)
 * =============================================================================
 * 모든 Tool은 defineTool()로 정의한다.
 *   - inputSchema(Zod)로 인자를 검증하고, 같은 스키마를 JSON Schema로 바꿔 모델에게 알려 준다.
 *   - [Phase 2] prepare(): 실행 전 단계. 실행해도 되는지 판단하고 승인 화면에 보여 줄 내용을 만든다.
 *       { type: "run" }      → 바로 실행
 *       { type: "approval" } → 사용자 승인 후 실행 (diff·명령 등을 보여 줌)
 *       { type: "deny" }     → 정책상 실행 불가
 *     승인을 기다리는 시간은 Tool 타임아웃에 포함되지 않도록 ToolService가 prepare와 execute 사이에서 처리한다.
 *   - execute(): 실제 동작. prepare가 만든 상태(state)를 받아 쓴다. (예: 미리 계산한 수정 결과)
 *
 * defineTool()은 제네릭 타입 정보를 감춘(type-erased) RegisteredTool을 돌려준다.
 * 서로 다른 인자 타입의 Tool들을 하나의 목록에 any 없이 담기 위한 방법이다.
 */
import type { z } from "zod";
import type { AgentConfig } from "@/shared/schemas/config";
import type { AuthUser } from "@/shared/schemas/auth";
import type { CitationRegistry } from "../agent/citation-registry";
import type { Workspace } from "./path-guard";
import type { ResolvedPaths } from "../services/config-service";
import type { DocumentService } from "../services/document-service";
import type { SearchService } from "../services/search-service";

/** Tool 위험도 (safe만 IDE·MCP에 노출) */
export type RiskLevel = "safe" | "moderate" | "dangerous";

/** 요청 경로: 웹 UI / IDE 가상 Agent 모델 / MCP */
export type ToolChannel = "web" | "ide" | "mcp";

/** 문서 Tool이 쓰는 서비스 (ToolService가 주입) */
export interface ToolServices {
  search: SearchService;
  documents: DocumentService;
}

/** Tool 실행 환경 */
export interface ToolContext {
  /** 중단 신호 (사용자 중지·실행 시간 초과·Tool 타임아웃) */
  signal: AbortSignal;
  /** [Phase 3] 작업 공간 (사용자 작업 폴더 + 공용 폴더). 경로는 path-guard의 resolveToolPath()로 해석한다. */
  workspace: Workspace;
  /** [Phase 3] 실행한 사용자 (쉘 정책의 역할 판정, 컬렉션 접근 권한) */
  user: AuthUser;
  /** 현재 설정 */
  config: AgentConfig;
  /** 절대 경로로 바꾼 주요 경로 */
  paths: ResolvedPaths;
  channel: ToolChannel;
  /** 문서 검색 대상 컬렉션 (null이면 전체) */
  collectionIds: string[] | null;
  /** 실행 안에서 인용 번호를 관리 (MCP처럼 실행 개념이 없으면 요청마다 새로 만든다) */
  citations: CitationRegistry;
  services: ToolServices;
}

/** 승인 화면에 보여 줄 내용 */
export interface ApprovalSpec {
  title: string;
  kind: "diff" | "command" | "text";
  detail: string;
  /** 모델이 밝힌 이유 */
  reason: string | null;
  /** 일치한 정책 규칙 (쉘) */
  ruleId: string | null;
  /** "이 세션 동안 허용" 선택 가능 여부 */
  allowSessionScope: boolean;
  /** 세션 허용 시 같은 작업을 알아보는 키 (예: "shell:git status") */
  grantKey: string | null;
}

/** prepare 결과 (작성자용, 상태 P 포함) */
export type Preparation<P> =
  | { type: "run"; state: P }
  | { type: "approval"; approval: ApprovalSpec; state: P }
  | { type: "deny"; reason: string };

/** Tool 정의 (작성자가 채우는 부분) */
export interface ToolDefinitionInput<S extends z.ZodType, P> {
  /** Tool 이름 (영문 snake_case, 모델이 이 이름으로 호출) */
  name: string;
  /** 모델이 읽는 설명. 언제 쓰는 Tool인지, 결과가 무엇인지 한국어로 구체적으로 쓴다. */
  description: string;
  /** 인자 스키마. 각 필드에 .describe()로 설명을 달면 모델에게 함께 전달된다. */
  inputSchema: S;
  riskLevel: RiskLevel;
  /** 설정에 따라 Tool을 숨길지 (예: 쉘 정책이 꺼져 있으면 run_shell 숨김). 기본: 항상 사용 */
  isAvailable?: (config: AgentConfig) => boolean;
  /** Tool별 실행 제한 시간(초). 기본: tools.timeoutSec */
  timeoutSec?: (config: AgentConfig) => number;
  /** 실행 전 판단 (승인 필요 여부 등). 실패는 ToolError로 던진다. */
  prepare?: (input: z.output<S>, context: ToolContext) => Promise<Preparation<P>>;
  /** 실제 동작. 실패는 ToolError로 던진다. 반환값은 모델에게 전달할 텍스트. */
  execute: (input: z.output<S>, context: ToolContext, state: P) => Promise<string>;
}

/** prepare를 거친 호출 (ToolService가 사용) */
export type PreparedCall =
  | { type: "run"; run: (context: ToolContext) => Promise<string> }
  | { type: "approval"; approval: ApprovalSpec; run: (context: ToolContext) => Promise<string> }
  | { type: "deny"; reason: string };

/** 레지스트리에 등록되는 Tool (제네릭 정보가 감춰진 형태) */
export interface RegisteredTool {
  readonly name: string;
  readonly description: string;
  readonly riskLevel: RiskLevel;
  readonly inputSchema: z.ZodType;
  isAvailable(config: AgentConfig): boolean;
  timeoutSec(config: AgentConfig): number;
  /** 인자 검증(실패 시 ZodError) → prepare → 실행 함수 준비 */
  prepare(rawInput: unknown, context: ToolContext): Promise<PreparedCall>;
}

/** Tool 정의 도우미 */
export function defineTool<S extends z.ZodType, P = undefined>(definition: ToolDefinitionInput<S, P>): RegisteredTool {
  return {
    name: definition.name,
    description: definition.description,
    riskLevel: definition.riskLevel,
    inputSchema: definition.inputSchema,
    isAvailable: (config) => definition.isAvailable?.(config) ?? true,
    timeoutSec: (config) => definition.timeoutSec?.(config) ?? config.tools.timeoutSec,
    async prepare(rawInput, context) {
      // parse()는 실패 시 ZodError를 던진다. ToolService가 이를 모델용 메시지로 바꾼다.
      const input = definition.inputSchema.parse(rawInput);
      // prepare가 없는 Tool은 상태 없이 바로 실행한다. (P의 기본값이 undefined)
      const preparation: Preparation<P> = definition.prepare
        ? await definition.prepare(input, context)
        : { type: "run", state: undefined as P };
      if (preparation.type === "deny") return preparation;
      const run = (ctx: ToolContext) => definition.execute(input, ctx, preparation.state);
      return preparation.type === "approval" ? { type: "approval", approval: preparation.approval, run } : { type: "run", run };
    },
  };
}
