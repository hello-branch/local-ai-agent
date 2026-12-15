/**
 * llama-server 실행 실패(spawn 오류) 처리 검증
 * =============================================================================
 * Windows 애플리케이션 제어(스마트 앱 컨트롤·WDAC)가 막으면 Node의 spawn()은 "error" 이벤트가 아니라
 * 동기 예외(code=UNKNOWN)를 던진다. start()가 이를 거부(reject)가 아닌 실패 결과로 돌려줘야
 * 화면 안내와 CPU 대체 실행(RuntimeService)이 동작한다.
 */
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { APP_CONTROL_HINT, LlamaProcess } from "@/server/runtime/llama-process";
import { tempDir } from "./helpers";

const mocked = vi.hoisted(() => ({ throwUnknown: false }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      if (mocked.throwUnknown) throw Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN", errno: -4094 });
      return actual.spawn(...args);
    },
  };
});

describe("LlamaProcess 실행 실패", () => {
  beforeEach(() => {
    mocked.throwUnknown = false;
  });

  it("spawn이 동기 예외를 던져도(보안 차단) 안내가 붙은 실패 결과를 돌려준다", async () => {
    mocked.throwUnknown = true;
    const dir = tempDir("laa-spawn-");
    const llama = new LlamaProcess("test", () => dir);
    const result = await llama.start(path.join(dir, "llama-server.exe"), [], "http://127.0.0.1:1", 5_000);
    expect(result).toMatchObject({ ok: false, oom: false });
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toContain("spawn UNKNOWN");
    expect(result.message).toContain(APP_CONTROL_HINT);
    expect(llama.running).toBe(false);
  });

  it("실행 파일이 없으면 차단 안내 없이 실패하고 실행 중으로 남지 않는다", async () => {
    const dir = tempDir("laa-spawn-");
    const llama = new LlamaProcess("test", () => dir);
    const result = await llama.start(path.join(dir, "missing.exe"), [], "http://127.0.0.1:1", 5_000);
    if (result.ok) throw new Error("unreachable");
    expect(result.message).toContain("ENOENT");
    expect(result.message).not.toContain(APP_CONTROL_HINT);
    expect(llama.running).toBe(false);
  });
});
