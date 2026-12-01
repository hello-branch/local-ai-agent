/**
 * ToolService – Tool 선택·정의 변환·안전한 실행
 * =============================================================================
 * 1) 업무 모드에 맞는 Tool 팩을 고르고, 꺼진 Tool·조건이 안 맞는 Tool·경로상 허용 안 되는 Tool을 뺀다.
 *    [Phase 4] 관리자가 승인한 플러그인 Tool도 해당 업무 모드에 함께 넣는다(PluginService).
 * 2) Zod 인자 스키마를 JSON Schema로 바꿔 모델에게 보낼 Tool 정의를 만든다.
 * 3) 모델이 요청한 호출을 실행한다.
 *      인자 JSON 파싱 → Tool 확인 → [prepare: Zod 검증 + 실행 판단]
 *        → (승인 필요) 승인 요청·대기  ← 이 시간은 Tool 타임아웃에 포함하지 않음
 *        → 실행 (Tool별 타임아웃 + 실행 중단 신호) → 결과 길이 제한
 *    실패해도 예외를 던지지 않고 { ok: false } 결과로 돌려준다.
 *    → Agent 루프가 오류 내용을 모델에게 전달해 스스로 고치게 한다(자가 교정).
 */
import { z } from "zod";
import type { AgentMode } from "@/shared/schemas/agent";
import type { ApprovalDecision } from "@/shared/types/agent-events";
import { CitationRegistry } from "../agent/citation-registry";
import { errorMessage, isAbortError } from "../errors";
import type { JsonSchema, ToolDefinition } from "../llm/types";
import { ALL_TOOLS, TOOL_PACKS } from "../tools/registry";
import { ToolError, type ToolErrorCode } from "../tools/tool-error";
import { truncateText } from "../tools/truncate";
import type { ApprovalSpec, RegisteredTool, ToolChannel, ToolContext, ToolServices } from "../tools/types";
import type { AuthUser } from "@/shared/schemas/auth";
import { narrowWorkspace, SYSTEM_ADMIN, workspaceFor } from "../workspace";
import type { ConfigService } from "./config-service";

/** [Phase 4] 플러그인 Tool 공급원 (PluginService). 테스트에서는 생략 가능 */
export interface ExtraToolSource {
  listTools(): { tool: RegisteredTool; modes: readonly AgentMode[] }[];
}

/** Tool 실행 결과 */
export type ToolExecutionResult =
  | { ok: true; output: string; durationMs: number }
  | { ok: false; code: ToolErrorCode; output: string; durationMs: number };

/** 실행 1건 동안 공통으로 쓰는 실행 범위 정보 */
export interface ToolRunScope {
  /** 실행 전체 중단 신호 */
  signal: AbortSignal;
  channel: ToolChannel;
  /** [Phase 3] 실행한 사용자 (작업 폴더·컬렉션 권한·쉘 역할) */
  user: AuthUser;
  collectionIds: string[] | null;
  citations: CitationRegistry;
  /** 사용자가 고른 하위 작업 폴더 (작업 폴더 기준 상대 경로, 비어 있으면 작업 폴더 전체) */
  workDir?: string | null;
  /** 승인 요청 함수 (웹 UI만 제공. 없으면 승인 필요 Tool은 실행 불가) */
  requestApproval?: (spec: ApprovalSpec, toolName: string) => Promise<ApprovalDecision>;
}

/** Zod 스키마 → 모델용 JSON Schema ($schema 메타 정보 제거) */
export function toModelJsonSchema(schema: z.ZodType): JsonSchema {
  // io: "input" → 기본값(default)이 있는 필드를 "선택" 항목으로 표시 (모델이 생략 가능)
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as JsonSchema;
  delete json.$schema;
  return json;
}

/** Zod 오류를 모델이 이해하기 쉬운 한국어 문장으로 */
function describeZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join(".") || "(인자 전체)"}: ${issue.message}`)
    .join("; ");
}

/** 기존 이름 호환 (Phase 1 테스트·코드에서 사용) */
export const truncateOutput = truncateText;

export class ToolService {
  constructor(
    private readonly configService: ConfigService,
    private readonly services: ToolServices,
    private readonly extraTools: ExtraToolSource | null = null,
  ) {}

  /** 업무 모드에서 사용할 Tool 목록 (기본 팩 + [Phase 4] 그 모드에 등록된 플러그인 Tool) */
  getToolsForMode(mode: AgentMode, channel: ToolChannel = "web"): RegisteredTool[] {
    const plugins = (this.extraTools?.listTools() ?? []).filter((e) => e.modes.includes(mode)).map((e) => e.tool.name);
    return this.filterTools([...TOOL_PACKS[mode], ...plugins], channel);
  }

  /** 이름 → Tool (기본 Tool 우선, 없으면 플러그인 Tool) */
  private lookup(name: string): RegisteredTool | undefined {
    return ALL_TOOLS.get(name) ?? this.extraTools?.listTools().find((e) => e.tool.name === name)?.tool;
  }

  /** 이름 목록 → 사용 가능한 Tool (설정·조건·경로로 거름) */
  filterTools(names: readonly string[], channel: ToolChannel): RegisteredTool[] {
    const config = this.configService.get();
    return names
      .map((name) => this.lookup(name))
      .filter(
        (tool): tool is RegisteredTool =>
          tool !== undefined &&
          config.tools.enabled[tool.name] !== false &&
          tool.isAvailable(config) &&
          // IDE·MCP 경로에는 읽기 전용(safe) Tool만 (승인 화면이 없으므로)
          (channel === "web" || tool.riskLevel === "safe"),
      );
  }

  /** 모델에게 전달할 OpenAI 형식 Tool 정의 */
  toDefinitions(tools: RegisteredTool[]): ToolDefinition[] {
    return tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: toModelJsonSchema(tool.inputSchema),
      },
    }));
  }

  /** Tool 실행용 컨텍스트 생성 */
  createContext(signal: AbortSignal, scope: Omit<ToolRunScope, "signal" | "requestApproval">): ToolContext {
    const paths = this.configService.getPaths();
    const config = this.configService.get();
    return {
      signal,
      workspace: this.resolveWorkspace(scope.user, scope.workDir),
      user: scope.user,
      config,
      paths,
      channel: scope.channel,
      collectionIds: scope.collectionIds,
      citations: scope.citations,
      services: this.services,
    };
  }

  /**
   * 사용자의 작업 공간 (선택한 하위 폴더로 좁힘)
   * 폴더가 없거나 작업 폴더 밖이면 ToolError를 던진다.
   */
  resolveWorkspace(user: AuthUser, workDir?: string | null) {
    const base = workspaceFor(this.configService.get(), this.configService.getPaths().workspaceDir, user);
    return narrowWorkspace(base, workDir);
  }

  /** 간단 실행 범위 (테스트·단발 호출용) */
  static simpleScope(signal: AbortSignal, channel: ToolChannel = "web", user: AuthUser = SYSTEM_ADMIN): ToolRunScope {
    return { signal, channel, user, collectionIds: null, citations: new CitationRegistry() };
  }

  /**
   * Tool 1건 실행
   * @param allowed 이번 실행에서 허용된 Tool 목록 (업무 모드 팩)
   * @param name    모델이 요청한 Tool 이름
   * @param rawArgs 모델이 생성한 인자 (JSON 문자열 또는 이미 파싱된 값)
   * @param scope   실행 범위 (중단 신호·경로·인용·승인 함수)
   */
  async execute(
    allowed: RegisteredTool[],
    name: string,
    rawArgs: string | unknown,
    scope: ToolRunScope | AbortSignal,
  ): Promise<ToolExecutionResult> {
    const runScope = scope instanceof AbortSignal ? ToolService.simpleScope(scope) : scope;
    let startedAt = Date.now();
    const config = this.configService.get();
    const failure = (code: ToolErrorCode, message: string): ToolExecutionResult => ({
      ok: false,
      code,
      output: `오류(${code}): ${message}`,
      durationMs: Date.now() - startedAt,
    });

    // 1) Tool 확인
    const tool = allowed.find((t) => t.name === name);
    if (!tool) {
      const names = allowed.map((t) => t.name).join(", ");
      return failure(this.lookup(name) ? "TOOL_DISABLED" : "UNKNOWN_TOOL", `'${name}' 도구는 지금 사용할 수 없습니다. 사용 가능: ${names}`);
    }

    // 2) 인자 JSON 파싱
    let args: unknown = rawArgs;
    if (typeof rawArgs === "string") {
      try {
        args = rawArgs.trim() === "" ? {} : JSON.parse(rawArgs);
      } catch {
        return failure("INVALID_JSON", `인자가 올바른 JSON이 아닙니다: ${rawArgs.slice(0, 200)}`);
      }
    }

    try {
      // 3) 준비: 인자 검증 + 실행 판단 (실행 전체 중단 신호만 적용)
      const prepared = await tool.prepare(args, this.createContext(runScope.signal, runScope));
      if (prepared.type === "deny") return failure("POLICY_DENIED", prepared.reason);

      // 4) 승인
      if (prepared.type === "approval") {
        if (!runScope.requestApproval) {
          return failure("APPROVAL_UNAVAILABLE", "사용자 승인이 필요한 작업은 웹 UI에서만 실행할 수 있습니다.");
        }
        const decision = await runScope.requestApproval(prepared.approval, tool.name);
        if (runScope.signal.aborted) return failure("CANCELLED", "실행이 중단되었습니다.");
        if (decision === "deny") return failure("USER_DENIED", "사용자가 이 작업을 거부했습니다. 다른 방법을 찾거나 거부된 내용을 답변에 밝히세요.");
        if (decision === "timeout") return failure("USER_DENIED", "승인 대기 시간이 지나 실행하지 않았습니다.");
        // 승인 대기 시간은 실행 시간에서 뺀다.
        startedAt = Date.now();
      }

      // 5) 실행: Tool 타임아웃 + 실행 전체 중단 신호
      const timeoutSec = tool.timeoutSec(config);
      const timeoutSignal = AbortSignal.timeout(timeoutSec * 1_000);
      const signal = AbortSignal.any([runScope.signal, timeoutSignal]);
      try {
        // Tool이 중단 신호를 무시하더라도 기다리지 않도록 타임아웃과 경쟁시킨다.
        const output = await Promise.race([
          prepared.run(this.createContext(signal, runScope)),
          new Promise<never>((_, reject) => {
            if (signal.aborted) reject(signal.reason);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
        ]);
        return { ok: true, output: truncateText(output, config.tools.maxOutputChars), durationMs: Date.now() - startedAt };
      } catch (error) {
        if (timeoutSignal.aborted && !runScope.signal.aborted) {
          return failure("TIMEOUT", `${timeoutSec}초 안에 끝나지 않아 중단했습니다. 범위를 좁혀 다시 시도하세요.`);
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof z.ZodError) {
        return failure("INVALID_ARGUMENTS", `인자 형식이 올바르지 않습니다 → ${describeZodError(error)}`);
      }
      if (error instanceof ToolError) return failure(error.code, error.message);
      if (runScope.signal.aborted || isAbortError(error)) return failure("CANCELLED", "실행이 중단되었습니다.");
      return failure("EXECUTION_ERROR", errorMessage(error));
    }
  }
}
