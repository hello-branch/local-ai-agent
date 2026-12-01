/**
 * AgentService(Agent 루프) 테스트
 * =============================================================================
 * 가짜 LLM(FakeProvider)으로 다음을 검증한다.
 *   - Tool 호출 → 결과 전달 → 최종 답변의 기본 흐름
 *   - 반복 횟수 상한 + gracefulStop 요약
 *   - 같은 호출 반복 감지(경고 → 종료)
 *   - 응답당 Tool 호출 수 상한, 전체 Tool 호출 수 상한
 *   - JSON Schema 모드(Gemma 3 방식) Tool 호출
 *   - 잘못된 인자 반복 시 종료
 *   - 사용자 중지
 *   - 요청별 상한은 설정값보다 크게 올릴 수 없음(clamp)
 */
import { describe, expect, it } from "vitest";
import { USER_CANCEL_REASON } from "@/server/services/agent-service";
import { collect, createTestServices, finished, toolCall } from "./helpers";

const ask = (content: string) => ({ messages: [{ role: "user" as const, content }], mode: "general" as const });

describe("AgentService", () => {
  it("Tool을 호출하고 결과를 받아 최종 답변을 낸다", async () => {
    const { agent, provider, runRepository } = createTestServices({
      steps: [
        () => ({ toolCalls: [toolCall("calculator", { expression: "1250000 * 3.3 / 100" })] }),
        (req) => {
          // 두 번째 호출에는 Tool 결과가 대화에 포함되어 있어야 한다.
          const toolMessage = req.messages.find((m) => m.role === "tool");
          expect(toolMessage?.content).toContain("41250");
          return { content: "결과는 41,250원입니다." };
        },
      ],
    });

    const events = await collect(agent.run(ask("1,250,000원의 3.3%는?"), new AbortController().signal));
    const end = finished(events);

    expect(end.stopReason).toBe("completed");
    expect(end.finalAnswer).toBe("결과는 41,250원입니다.");
    expect(end.stats.iterations).toBe(2);
    expect(end.stats.toolCalls).toBe(1);
    expect(events.some((e) => e.type === "tool_result" && e.ok)).toBe(true);
    // 네이티브 모드에서는 tools가 요청에 포함된다.
    expect(provider.requests[0]?.tools?.map((t) => t.function.name)).toContain("calculator");
    // 실행 기록이 저장된다.
    expect(runRepository.records).toHaveLength(1);
    expect(runRepository.records[0]?.tools[0]?.name).toBe("calculator");
  });

  it("반복 횟수 상한에 도달하면 Tool 없이 요약한다(gracefulStop)", async () => {
    let call = 0;
    const { agent, provider } = createTestServices({
      steps: [
        (req) => {
          call += 1;
          // 요약 호출(Tool 없음)이면 요약 텍스트를 돌려준다.
          if (!req.tools) return { content: "지금까지 확인한 내용 요약" };
          // 매번 다른 인자로 호출해 반복 감지에는 걸리지 않게 한다.
          return { toolCalls: [toolCall("calculator", { expression: `${call} + 1` }, `c${call}`)] };
        },
      ],
      config: { agent: { maxIterations: 3 } },
    });

    const events = await collect(agent.run(ask("계속 계산해"), new AbortController().signal));
    const end = finished(events);

    expect(end.stopReason).toBe("max_iterations");
    expect(end.summarized).toBe(true);
    expect(end.finalAnswer).toBe("지금까지 확인한 내용 요약");
    expect(end.stats.iterations).toBe(3);
    // 마지막(요약) 요청에는 Tool이 없고 상한 안내 문구가 들어간다.
    const last = provider.requests.at(-1)!;
    expect(last.tools).toBeUndefined();
    expect(JSON.stringify(last.messages)).toContain("실행 상한");
  });

  it("요청의 상한은 설정값보다 크게 올릴 수 없다", async () => {
    const { agent } = createTestServices({
      steps: [() => ({ content: "끝" })],
      config: { agent: { maxIterations: 5 } },
    });
    const events = await collect(
      agent.run({ ...ask("안녕"), limits: { maxIterations: 50, maxWallTimeSec: 30 } }, new AbortController().signal),
    );
    const started = events.find((e) => e.type === "run_started");
    expect(started?.type === "run_started" && started.limits.maxIterations).toBe(5);
    expect(started?.type === "run_started" && started.limits.maxWallTimeSec).toBe(30);
  });

  it("같은 호출을 반복하면 경고 후 종료한다", async () => {
    const { agent } = createTestServices({
      steps: [
        (req) =>
          req.tools
            ? { toolCalls: [toolCall("get_current_time", {}, `t${Math.random()}`)] }
            : { content: "요약" },
      ],
      config: { agent: { loopDetectThreshold: 3, maxIterations: 10 } },
    });

    const events = await collect(agent.run(ask("시간"), new AbortController().signal));
    const end = finished(events);

    expect(end.stopReason).toBe("loop_detected");
    // 1,2회는 실행, 3회째 경고(실행 안 함), 4회째 종료
    expect(end.stats.toolCalls).toBe(2);
    expect(events.some((e) => e.type === "warning" && e.message.includes("반복"))).toBe(true);
  });

  it("응답 1회의 Tool 호출 수 상한을 넘는 호출은 건너뛴다", async () => {
    const { agent, provider } = createTestServices({
      steps: [
        () => ({
          toolCalls: [
            toolCall("calculator", { expression: "1+1" }, "a"),
            toolCall("calculator", { expression: "2+2" }, "b"),
            toolCall("calculator", { expression: "3+3" }, "c"),
          ],
        }),
        () => ({ content: "완료" }),
      ],
      config: { agent: { maxToolCallsPerIteration: 2 } },
    });

    const end = finished(await collect(agent.run(ask("계산 3개"), new AbortController().signal)));
    expect(end.stats.toolCalls).toBe(2);
    // 건너뛴 호출에도 tool 응답 메시지가 있어야 대화 형식이 깨지지 않는다.
    const toolMessages = provider.requests[1]!.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(3);
    expect(toolMessages[2]?.content).toContain("실행하지 않음");
  });

  it("전체 Tool 호출 수 상한에 도달하면 종료한다", async () => {
    let n = 0;
    const { agent } = createTestServices({
      steps: [
        (req) => {
          n += 1;
          return req.tools ? { toolCalls: [toolCall("calculator", { expression: `${n}*2` }, `x${n}`)] } : { content: "요약" };
        },
      ],
      config: { agent: { maxTotalToolCalls: 2, maxIterations: 10 } },
    });
    const end = finished(await collect(agent.run(ask("계속"), new AbortController().signal)));
    expect(end.stopReason).toBe("max_tool_calls");
    expect(end.stats.toolCalls).toBe(2);
  });

  it("JSON Schema 모드 모델도 Tool을 호출할 수 있다", async () => {
    const { agent, provider } = createTestServices({
      toolCallMode: "json_schema",
      steps: [
        () => ({ content: JSON.stringify({ type: "tool_call", name: "calculator", arguments: { expression: "6*7" } }) }),
        () => ({ content: JSON.stringify({ type: "final", content: "답은 42입니다." }) }),
      ],
    });

    const events = await collect(agent.run(ask("6 곱하기 7"), new AbortController().signal));
    const end = finished(events);

    expect(end.stopReason).toBe("completed");
    expect(end.finalAnswer).toBe("답은 42입니다.");
    // JSON 모드: tools 대신 jsonSchema로 요청하고, Tool 결과는 user 메시지로 변환된다.
    expect(provider.requests[0]?.tools).toBeUndefined();
    expect(provider.requests[0]?.jsonSchema).toBeDefined();
    expect(provider.requests[1]?.messages.some((m) => m.role === "user" && m.content.includes("<tool_result"))).toBe(true);
    expect(provider.requests[1]?.messages.some((m) => m.role === "tool")).toBe(false);
  });

  it("잘못된 Tool 인자가 재시도 한도를 넘으면 종료한다", async () => {
    let n = 0;
    const { agent } = createTestServices({
      steps: [
        (req) => {
          n += 1;
          // expression 대신 잘못된 필드 → 매번 INVALID_ARGUMENTS
          return req.tools ? { toolCalls: [toolCall("calculator", { wrong: n }, `w${n}`)] } : { content: "요약" };
        },
      ],
      config: { agent: { maxInvalidToolCallRetries: 2, maxIterations: 10 } },
    });
    const events = await collect(agent.run(ask("계산"), new AbortController().signal));
    const end = finished(events);
    expect(end.stopReason).toBe("invalid_tool_calls");
    // 모델에게 전달된 오류 메시지에 원인이 담긴다.
    const results = events.filter((e) => e.type === "tool_result");
    expect(results[0]?.type === "tool_result" && results[0].output).toContain("INVALID_ARGUMENTS");
  });

  it("사용자가 중지하면 cancelled로 끝나고 요약하지 않는다", async () => {
    const controller = new AbortController();
    const { agent, provider } = createTestServices({
      steps: [
        async (req) => {
          // LLM 생성 도중 사용자가 중지
          controller.abort(USER_CANCEL_REASON);
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (req.signal.aborted) throw new DOMException("중단됨", "AbortError");
          return { content: "도달하면 안 됨" };
        },
      ],
    });
    const end = finished(await collect(agent.run(ask("긴 작업"), controller.signal)));
    expect(end.stopReason).toBe("cancelled");
    expect(end.summarized).toBe(false);
    expect(provider.requests).toHaveLength(1);
  });

  it("요약(gracefulStop) 도중 중지하면 cancelled로 끝난다", async () => {
    const controller = new AbortController();
    const { agent } = createTestServices({
      steps: [
        async (req) => {
          if (req.tools) return { toolCalls: [toolCall("get_current_time", {})] };
          // 요약 호출 중 사용자가 중지
          controller.abort(USER_CANCEL_REASON);
          throw new DOMException("중단됨", "AbortError");
        },
      ],
      config: { agent: { maxIterations: 1 } },
    });
    const end = finished(await collect(agent.run(ask("시간"), controller.signal)));
    expect(end.stopReason).toBe("cancelled");
    expect(end.summarized).toBe(false);
  });

  it("모델이 준비되지 않았으면 오류로 바로 끝난다", async () => {
    const services = createTestServices({ steps: [() => ({ content: "x" })] });
    const agent = new (services.agent.constructor as typeof import("@/server/services/agent-service").AgentService)(
      services.configService,
      {
        ensureReady: async () => {
          throw new Error("모델이 준비되지 않았습니다.");
        },
      },
      services.toolService,
      services.provider,
      services.queue,
      services.runRepository,
      services.approvalService,
    );
    const end = finished(await collect(agent.run(ask("안녕"), new AbortController().signal)));
    expect(end.stopReason).toBe("error");
    expect(end.errorMessage).toContain("준비되지 않았습니다");
  });
});
