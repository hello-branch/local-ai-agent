/**
 * Tool 레지스트리와 업무별 Tool 팩 (설계서 §8.1)
 * =============================================================================
 * 작은 모델은 Tool이 많을수록 잘못 고르고, Tool 정의가 길수록 프롬프트 처리(prefill)가 느려진다.
 * 그래서 업무 모드마다 꼭 필요한 Tool만 묶어서(팩) 모델에게 보여 준다.
 *
 *   general : 공통 + 파일 읽기
 *   docs    : 공통 + 문서 컬렉션·검색·주변 문맥         [Phase 2]
 *   code    : 공통 + 파일 목록·읽기·코드 검색 + 수정 제안(승인) + 쉘(정책)
 *   data    : 공통 + 파일 목록 + 데이터 구조·SQL + 파일 저장(승인) + 쉘(정책)
 *
 * 설정에서 꺼진 Tool(tools.enabled), 조건이 맞지 않는 Tool(isAvailable, 예: 쉘 꺼짐),
 * 웹 UI가 아닌 경로(IDE·MCP)의 safe 이외 Tool은 ToolService가 걸러 낸다.
 */
import type { AgentMode } from "@/shared/schemas/agent";
import { calculatorTool, getCurrentTimeTool } from "./builtin/common-tools";
import { listFilesTool, readFileTool, searchCodeTool } from "./builtin/file-tools";
import { describeDataTool, queryDataTool } from "./data/data-tools";
import { getDocumentSectionTool, listCollectionsTool, searchDocumentsTool } from "./docs/doc-tools";
import { runShellTool } from "./shell/shell-tool";
import type { RegisteredTool } from "./types";
import { proposePatchTool, writeFileTool } from "./write/write-tools";

/** 전체 Tool 목록 (이름 → Tool) */
export const ALL_TOOLS: ReadonlyMap<string, RegisteredTool> = new Map(
  [
    getCurrentTimeTool,
    calculatorTool,
    listFilesTool,
    readFileTool,
    searchCodeTool,
    describeDataTool,
    queryDataTool,
    listCollectionsTool,
    searchDocumentsTool,
    getDocumentSectionTool,
    proposePatchTool,
    writeFileTool,
    runShellTool,
  ].map((tool) => [tool.name, tool]),
);

/** 업무 모드별 Tool 이름 목록 */
export const TOOL_PACKS: Record<AgentMode, readonly string[]> = {
  general: ["get_current_time", "calculator", "list_files", "read_file"],
  docs: ["get_current_time", "calculator", "list_collections", "search_documents", "get_document_section"],
  code: ["get_current_time", "calculator", "list_files", "read_file", "search_code", "propose_patch", "run_shell"],
  data: ["get_current_time", "calculator", "list_files", "describe_data", "query_data", "write_file", "run_shell"],
};

/** MCP로 IDE에 노출하는 Tool (설계서 §11.2 ③: 읽기 전용 문서·데이터 Tool) */
export const MCP_TOOLS: readonly string[] = [
  "list_collections",
  "search_documents",
  "get_document_section",
  "describe_data",
  "query_data",
];
