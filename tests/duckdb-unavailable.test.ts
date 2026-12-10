/**
 * DuckDB를 불러올 수 없을 때의 동작 (Windows 스마트 앱 컨트롤·WDAC 차단, 바이너리 누락)
 *   - 서버 시작 경로(registry → data-tools → duckdb-session)는 DuckDB를 불러오지 않는다.
 *   - 데이터 Tool만 UNSUPPORTED 오류를 내고, 다른 Tool은 그대로 동작한다.
 *
 * @duckdb/node-api를 "불러오는 순간 차단 오류를 던지는 모듈"로 바꿔 실제 차단 상황을 흉내 낸다.
 */
import { describe, expect, it, vi } from "vitest";
import { ToolError } from "@/server/tools/tool-error";
import { createTestServices } from "./helpers";

vi.mock("@duckdb/node-api", () => {
  const error = new Error(
    "An Application Control policy has blocked this file.\n\\\\?\\C:\\app\\node_modules\\@duckdb\\node-bindings-win32-x64\\duckdb.node",
  );
  (error as NodeJS.ErrnoException).code = "ERR_DLOPEN_FAILED";
  throw error;
});

describe("DuckDB를 불러올 수 없을 때", () => {
  it("Tool 등록·서비스 구성은 DuckDB 없이 성공한다", async () => {
    const registry = await import("@/server/tools/registry");
    expect(registry.ALL_TOOLS.has("query_data")).toBe(true);
    expect(() => createTestServices()).not.toThrow();
  });

  it("세션 생성은 차단 원인을 알려 주는 ToolError(UNSUPPORTED)로 실패한다", async () => {
    const { DuckDbSession } = await import("@/server/tools/data/duckdb-session");
    const { configService } = createTestServices();
    const error = await DuckDbSession.create(configService.get().data, configService.getPaths().duckdbExtensionDir).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ToolError);
    expect((error as ToolError).code).toBe("UNSUPPORTED");
    expect((error as ToolError).message).toMatch(/스마트 앱 컨트롤/);
  });
});
