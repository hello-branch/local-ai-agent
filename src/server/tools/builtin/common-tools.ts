/**
 * 공통 Tool: get_current_time, calculator (설계서 §8.3)
 * =============================================================================
 * 모든 업무 모드에서 쓰는 위험도 safe Tool.
 * 작은 모델은 날짜 계산과 사칙연산에서 자주 틀리므로, 이런 작업은 Tool에 맡기도록 한다.
 */
import { z } from "zod";
import { ToolError } from "../tool-error";
import { defineTool } from "../types";
import { evaluateExpression } from "./expression-parser";

/** 현재 날짜·시간 */
export const getCurrentTimeTool = defineTool({
  name: "get_current_time",
  description:
    "현재 날짜와 시간, 요일을 알려 준다. '오늘', '이번 주', '며칠 남았는지' 등 날짜 기준이 필요한 질문에 먼저 사용한다.",
  riskLevel: "safe",
  inputSchema: z.object({
    timezone: z
      .string()
      .default("Asia/Seoul")
      .describe("IANA 시간대 이름. 생략하면 Asia/Seoul(한국 시간)"),
  }),
  async execute({ timezone }) {
    const now = new Date();
    let formatted: string;
    try {
      formatted = new Intl.DateTimeFormat("ko-KR", {
        timeZone: timezone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
    } catch {
      throw new ToolError("INVALID_ARGUMENTS", `알 수 없는 시간대입니다: ${timezone}. 예: Asia/Seoul`);
    }
    return JSON.stringify({ timezone, localTime: formatted, isoUtc: now.toISOString() });
  },
});

/** 수식 계산 */
export const calculatorTool = defineTool({
  name: "calculator",
  description:
    "수식을 정확하게 계산한다. 사칙연산(+ - * /), 나머지(%), 거듭제곱(^), 괄호와 함수 sqrt, abs, round(x,자릿수), floor, ceil, log, ln, exp, sin, cos, tan, min, max, pow, 상수 pi, e를 지원한다. 숫자 계산은 직접 하지 말고 이 도구를 사용한다.",
  riskLevel: "safe",
  inputSchema: z.object({
    expression: z.string().min(1).max(500).describe("계산할 수식. 예: (1200000 * 0.033) + 15000"),
  }),
  async execute({ expression }) {
    try {
      const result = evaluateExpression(expression);
      // 부동소수점 오차(0.1+0.2=0.30000000000000004)를 줄이기 위해 유효숫자 15자리로 정리
      const value = Number(result.toPrecision(15));
      return JSON.stringify({ expression, result: value, formatted: value.toLocaleString("ko-KR") });
    } catch (error) {
      throw new ToolError("INVALID_ARGUMENTS", `수식 오류: ${(error as Error).message}`);
    }
  },
});
