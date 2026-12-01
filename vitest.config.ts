/**
 * Vitest(단위 테스트) 설정
 *
 * - 테스트 파일 위치: tests/**\/*.test.ts
 * - `@/` 경로 별칭을 tsconfig와 동일하게 src/로 연결한다.
 * - 서버 코드(Agent 루프, Guardrail, Tool 등)를 Node 환경에서 검사한다.
 *   실제 llama-server 없이도 동작하도록 테스트에서는 가짜 LLM Provider를 사용한다.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // tsconfig.json의 paths("@/*" → "./src/*")와 같은 규칙
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    // 서버 코드 테스트이므로 브라우저 DOM 대신 Node 환경을 사용
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // DuckDB 등 네이티브 모듈 초기화 시간을 고려한 넉넉한 제한 시간(ms)
    testTimeout: 20_000,
  },
});
