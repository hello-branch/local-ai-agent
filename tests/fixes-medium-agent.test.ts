/**
 * 코드 리뷰 중간 등급 수정 회귀 테스트 (Agent·승인·인용)
 * =============================================================================
 *   A-2. "이 세션 동안 허용"이 작업 폴더를 바꾼 뒤에도 남는 문제 → 키를 판정된 절대 경로 + JSON argv로 만든다.
 *   A-3. 시간 초과 후 gracefulStop 요약이 압축 단계에서 이미 중단된 실행 신호 때문에 실패하는 문제
 *   A-4. 이전 답변의 [n] 인용 번호가 이번 실행의 다른 출처로 연결되는 문제 → 보낼 때 인용 번호 제거
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/shared/types/agent-events";
import { shellGrantKey } from "@/server/tools/shell/shell-tool";
import { stripCitationMarkers, toConversation, type ChatTurn } from "@/stores/chat-store";
import { collect, createTestServices, finished, tempDir, toolCall } from "./helpers";

describe("A-2 쉘 세션 허용 키", () => {
  it("argv 경계와 실행 위치(절대 경로)가 키에 반영된다", () => {
    expect(shellGrantKey(["foo", "a b"], "C:\\ws")).not.toBe(shellGrantKey(["foo", "a", "b"], "C:\\ws"));
    expect(shellGrantKey(["npm", "test"], "C:\\ws\\projA")).not.toBe(shellGrantKey(["npm", "test"], "C:\\ws\\projB"));
  });

  it("같은 세션이라도 작업 폴더를 바꾸면 다시 승인을 받는다", async () => {
    const workspace = tempDir("laa-ws-");
    fs.mkdirSync(path.join(workspace, "projA"));
    fs.mkdirSync(path.join(workspace, "projB"));
    const services = createTestServices({
      config: {
        paths: { workspaceDir: workspace },
        shell: { mode: "enabled", rules: [{ id: "node-e", pattern: "node -e", match: "prefix", action: "ask" }] },
      },
      steps: [
        (req) =>
          req.messages.some((m) => m.role === "tool")
            ? { content: "끝" }
            : { toolCalls: [toolCall("run_shell", { command: 'node -e "console.log(1+1)"' }, "s1")] },
      ],
    });
    const sessionId = crypto.randomUUID();
    let approvals = 0;
    const onEvent = (event: AgentEvent) => {
      if (event.type === "approval_required") {
        approvals += 1;
        services.approvalService.resolve(event.request.approvalId, "approve_session");
      }
    };
    const run = (workDir: string) =>
      collect(
        services.agent.run(
          { messages: [{ role: "user", content: "실행" }], mode: "code", sessionId, workDir },
          new AbortController().signal,
        ),
        onEvent,
      );

    await run("projA");
    expect(approvals).toBe(1);
    // 같은 폴더·같은 명령 → 세션 허용으로 바로 실행
    await run("projA");
    expect(approvals).toBe(1);
    // 다른 폴더 → 모델이 준 cwd는 똑같이 "."이지만 다시 묻는다.
    await run("projB");
    expect(approvals).toBe(2);
  });
});

describe("A-3 시간 초과 후 요약", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("컨텍스트가 커서 압축 기준을 넘어도 요약이 성공한다", async () => {
    // 실행 시계(setTimeout)만 가짜로 돌려 10초 상한을 즉시 넘긴다.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const big = "업무 보고서 내용 ".repeat(400);
    const isCompression = (r: { jsonSchema?: unknown }) => Boolean(r.jsonSchema && JSON.stringify(r.jsonSchema).includes("conversation"));
    const { agent, provider } = createTestServices({
      config: { llm: { contextSize: 4_096 }, context: { triggerRatio: 0.5, minSavingsTokens: 100 } },
      steps: [
        (request) => {
          // 압축 요청은 형식 오류로 실패시켜(실패 1회) 요약 시점에도 압축 대상이 남게 한다.
          if (isCompression(request)) return { content: "형식 오류" };
          // Tool 없는 호출 = gracefulStop 요약
          if (!request.tools) return { content: "지금까지의 요약" };
          // 일반 호출: 실행 시간 상한을 넘기고 중단될 때까지 기다린다.
          return new Promise((_, reject) => {
            request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
            vi.advanceTimersByTime(11_000);
          });
        },
      ],
    });
    const events = await collect(
      agent.run(
        {
          messages: [
            { role: "user", content: big },
            { role: "assistant", content: big },
            { role: "user", content: "요약해 줘" },
            { role: "assistant", content: "요약했습니다." },
            { role: "user", content: "1+1을 계산해 줘" },
          ],
          mode: "general",
          limits: { maxWallTimeSec: 10 },
        },
        new AbortController().signal,
      ),
    );
    const end = finished(events);
    expect(end.stopReason).toBe("timeout");
    expect(events.some((e) => e.type === "warning" && e.message.includes("요약에 실패"))).toBe(false);
    expect(end.summarized).toBe(true);
    expect(end.finalAnswer).toBe("지금까지의 요약");
    // 요약 호출 직전에는 압축을 시도하지 않는다(실행 시작 때 1회만).
    expect(provider.requests.filter(isCompression)).toHaveLength(1);
  });
});

describe("A-4 이전 답변의 인용 번호", () => {
  it("인용 번호를 지우고 코드·링크는 그대로 둔다", () => {
    expect(stripCitationMarkers("연차는 이월되지 않습니다 [2]. 예외가 있습니다[1][3].")).toBe(
      "연차는 이월되지 않습니다. 예외가 있습니다.",
    );
    expect(stripCitationMarkers("근거 [1, 3]")).toBe("근거");
    expect(stripCitationMarkers("값은 `arr[0]`입니다 [1].\n```ts\nconst x = list[2];\n```")).toBe(
      "값은 `arr[0]`입니다.\n```ts\nconst x = list[2];\n```",
    );
    expect(stripCitationMarkers("[1](http://x) 참고")).toBe("[1](http://x) 참고");
  });

  it("서버로 보내는 대화 기록에서 이전 답변의 인용 번호만 지운다", () => {
    const turns: ChatTurn[] = [
      { id: "u1", role: "user", text: "질문 [1]", mode: "docs" },
      {
        id: "a1",
        role: "assistant",
        status: "done",
        liveText: "",
        finalAnswer: "답변입니다 [2].",
        toolCalls: [],
        approvals: [],
        warnings: [],
        citations: [],
        iteration: 1,
        queuePosition: null,
      },
    ];
    expect(toConversation(turns)).toEqual([
      { role: "user", content: "질문 [1]" },
      { role: "assistant", content: "답변입니다." },
    ]);
  });
});
