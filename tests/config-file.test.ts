/**
 * 저장소의 설정 파일(config/agent.config.jsonc)이 스키마를 통과하는지 확인 – [Phase 4]
 * 설정 항목을 추가·변경할 때 주석·값 오류를 바로 잡기 위한 회귀 테스트
 */
import fs from "node:fs";
import { parse } from "jsonc-parser";
import { describe, expect, it } from "vitest";
import { agentConfigSchema } from "@/shared/schemas/config";

describe("설정 파일", () => {
  it("config/agent.config.jsonc가 스키마 검증을 통과한다", () => {
    const raw = parse(fs.readFileSync("config/agent.config.jsonc", "utf8"));
    const result = agentConfigSchema.safeParse(raw);
    expect(result.success, result.success ? "" : JSON.stringify(result.error.issues)).toBe(true);
    expect(result.data?.completion.enabled).toBe(false);
    expect(result.data?.ocr.vlm.enabled).toBe(false);
  });
});
