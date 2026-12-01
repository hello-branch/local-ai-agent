/**
 * 보안 리뷰 지적 사항 수정 검증 – 인증·플러그인·MCP·설정 파일
 * =============================================================================
 *   - 승인 후 바뀐 플러그인은 다음 스캔 전이라도 실행 시점에 거부, 링크·정션은 오류
 *   - MCP 배치 크기 상한, 배치 안의 tools/call은 호출마다 요청 수 제한
 *   - 로그인: 없는 사용자도 더미 해시로 검증(시간 차이 제거), 잠김 안내는 비밀번호가 맞을 때만, IP별 실패 제한
 *   - 단일 모드에서 틀린 API 키는 거부
 *   - 관리자 강등 시 API 키 권한 축소, 비활성화 시 키 폐기
 *   - 설정 파일을 실행 중 잘못 고치면 마지막 정상 값 사용
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AuthUser } from "@/shared/schemas/auth";
import { CitationRegistry } from "@/server/agent/citation-registry";
import * as password from "@/server/auth/password";
import { AppDatabase } from "@/server/db/database";
import { McpService, MAX_BATCH_SIZE } from "@/server/mcp/mcp-service";
import { AuditRepository } from "@/server/repositories/audit-repository";
import { InMemoryConfigRepository } from "@/server/repositories/config-repository";
import { CachedJsoncFile } from "@/server/repositories/jsonc-file";
import { SettingsRepository } from "@/server/repositories/settings-repository";
import { toAuthUser } from "@/server/repositories/user-repository";
import { ApiKeyService } from "@/server/services/api-key-service";
import { AuthService } from "@/server/services/auth-service";
import { ConfigService } from "@/server/services/config-service";
import { PluginService } from "@/server/services/plugin-service";
import { ToolService } from "@/server/services/tool-service";
import { UserService } from "@/server/services/user-service";
import { createTestServices, tempDir } from "./helpers";

// verifyPassword 호출을 관찰하기 위해 원래 구현을 감싼 spy로 바꾼다.
vi.mock("@/server/auth/password", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/auth/password")>();
  return { ...original, verifyPassword: vi.fn(original.verifyPassword) };
});

/** 인증 관련 서비스 묶음 */
function authServices(config: Record<string, unknown> = {}) {
  const services = createTestServices({ config: { mode: "multi", ...config } });
  const audit = new AuditRepository(services.database);
  const auth = new AuthService(services.configService, services.userRepository, audit);
  const apiKeys = new ApiKeyService(services.configService, services.userRepository, audit, auth);
  const users = new UserService(services.userRepository, audit, services.documentService, services.configService);
  return { ...services, audit, auth, apiKeys, users };
}

async function addUser(s: ReturnType<typeof authServices>, username: string, role: "admin" | "user" = "user"): Promise<AuthUser> {
  const info = await s.users.create(s.admin, { username, displayName: username, password: "password-1234", role, dailyTokenQuota: null });
  return toAuthUser(info);
}

// -----------------------------------------------------------------------------

describe("플러그인 실행 시점 무결성 확인", () => {
  function setup() {
    const dir = tempDir("laa-plugins-");
    fs.mkdirSync(path.join(dir, "echo"));
    fs.writeFileSync(path.join(dir, "echo", "run.mjs"), "process.stdout.write('원본 실행')");
    fs.writeFileSync(
      path.join(dir, "echo", "plugin.json"),
      JSON.stringify({
        id: "echo",
        name: "에코",
        version: "1.0.0",
        tools: [{ name: "echo_tool", description: "테스트용 도구 설명입니다.", type: "command", riskLevel: "safe", command: { runtime: "node", entry: "run.mjs" } }],
      }),
    );
    const config = new ConfigService(new InMemoryConfigRepository({ plugins: { dir } }));
    const database = new AppDatabase(":memory:");
    const audit = new AuditRepository(database);
    const plugins = new PluginService(config, new SettingsRepository(database), audit);
    const { admin, documentService, searchService } = createTestServices();
    const tools = new ToolService(config, { search: searchService, documents: documentService }, plugins);
    plugins.scan();
    plugins.setEnabled(admin, "echo", true);
    const run = () =>
      tools.execute(tools.getToolsForMode("general"), "echo_tool", {}, {
        signal: new AbortController().signal,
        channel: "web",
        user: admin,
        collectionIds: null,
        citations: new CitationRegistry(),
      });
    return { dir, plugins, tools, audit, run };
  }

  it("승인 후 스크립트를 고치면 다시 스캔하기 전에도 실행을 거부하고 '변경됨'으로 표시한다", async () => {
    const { dir, plugins, tools, audit, run } = setup();
    const ok = await run();
    expect(ok.ok, ok.output).toBe(true);
    expect(ok.output).toContain("원본 실행");

    fs.writeFileSync(path.join(dir, "echo", "run.mjs"), "process.stdout.write('바꿔치기한 코드가 실행됨!!')");
    const denied = await run();
    expect(denied.ok).toBe(false);
    expect(denied.output).not.toContain("바꿔치기");
    expect(denied.output).toContain("실행 거부");
    expect(plugins.list()[0]!.status).toBe("changed");
    expect(tools.getToolsForMode("general").some((t) => t.name === "echo_tool")).toBe(false);
    expect(audit.list({ limit: 10 }).some((a) => a.action === "plugin.integrity_failed")).toBe(true);
  }, 30_000);

  it("내용이 같으면(다시 저장만 함) 지문이 달라도 계속 실행된다", async () => {
    const { dir, run } = setup();
    const file = path.join(dir, "echo", "run.mjs");
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(file, later, later);
    const result = await run();
    expect(result.ok, result.output).toBe(true);
  }, 30_000);

  it("플러그인 폴더 안의 링크·정션은 오류로 처리한다", () => {
    const { dir, plugins } = setup();
    const outside = tempDir("laa-outside-");
    try {
      fs.symlinkSync(outside, path.join(dir, "echo", "linked"), "junction");
    } catch {
      return; // 링크를 만들 수 없는 환경이면 건너뜀
    }
    const [info] = plugins.scan();
    expect(info!.status).toBe("error");
    expect(info!.error).toContain("심볼릭 링크");
  });
});

// -----------------------------------------------------------------------------

describe("MCP 배치", () => {
  const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "list_collections", arguments: {} } });

  it(`배치는 최대 ${MAX_BATCH_SIZE}개까지, 넘으면 하나도 실행하지 않고 오류`, async () => {
    const s = createTestServices();
    const mcp = new McpService(s.configService, s.toolService);
    const signal = new AbortController().signal;
    const big = Array.from({ length: MAX_BATCH_SIZE + 1 }, (_, i) => call(i));
    const responses = await mcp.handle(big, signal);
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({ id: null, error: { code: -32600 } });

    const ok = await mcp.handle(big.slice(0, MAX_BATCH_SIZE), signal);
    expect(ok).toHaveLength(MAX_BATCH_SIZE);
    expect(McpService.countToolCalls(big)).toBe(MAX_BATCH_SIZE + 1);
  });

  it("배치 안의 tools/call도 호출마다 요청 수 제한을 받는다", async () => {
    const s = createTestServices({ config: { gateway: { maxRequestsPerMinute: 2 } } });
    const mcp = new McpService(s.configService, s.toolService);
    const responses = await mcp.handle([call(1), call(2), call(3)], new AbortController().signal, s.admin, { rateKey: "key:test" });
    expect(responses).toHaveLength(3);
    expect("result" in responses[0]!).toBe(true);
    expect("result" in responses[1]!).toBe(true);
    expect(responses[2]).toMatchObject({ id: 3, error: { code: -32029 } });
  });
});

// -----------------------------------------------------------------------------

describe("로그인 정보 노출·대입 방어", () => {
  it("없는 사용자도 더미 해시로 scrypt 검증을 한다 (응답 시간으로 계정 존재 여부를 알 수 없음)", async () => {
    const s = authServices();
    const spy = vi.mocked(password.verifyPassword);
    spy.mockClear();
    await expect(s.auth.login("nobody", "whatever", "10.0.0.9")).rejects.toThrow("올바르지 않습니다");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![1].startsWith("scrypt$")).toBe(true);
  });

  it("잠긴 계정은 비밀번호가 맞을 때만 '잠김'을 알리고, 틀리면 일반 실패 문구", async () => {
    const s = authServices({ users: { maxLoginAttempts: 3 } });
    await addUser(s, "kim");
    for (let i = 0; i < 3; i += 1) await expect(s.auth.login("kim", "wrong", "10.0.0.5")).rejects.toThrow("올바르지 않습니다");
    // 잠긴 뒤에도 틀린 비밀번호에는 잠김 여부를 알려 주지 않는다.
    await expect(s.auth.login("kim", "wrong", "10.0.0.5")).rejects.toThrow("올바르지 않습니다");
    await expect(s.auth.login("kim", "password-1234", "10.0.0.5")).rejects.toThrow("잠겼습니다");
    // 서버 PC(루프백)에서는 올바른 비밀번호면 잠금과 관계없이 로그인 (관리자 잠금 DoS 방지)
    await expect(s.auth.login("kim", "password-1234", "127.0.0.1")).resolves.toMatchObject({ user: { username: "kim" } });
  });

  it("같은 IP에서 10번 실패하면 계정과 관계없이 잠시 막는다", async () => {
    const s = authServices({ users: { maxLoginAttempts: 20 } });
    await addUser(s, "lee");
    for (let i = 0; i < 10; i += 1) await expect(s.auth.login(`ghost${i}`, "x", "10.0.0.66")).rejects.toThrow("올바르지 않습니다");
    // 올바른 계정·비밀번호라도 이 IP는 제한
    await expect(s.auth.login("lee", "password-1234", "10.0.0.66")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    // 다른 IP는 영향 없음
    await expect(s.auth.login("lee", "password-1234", "10.0.0.67")).resolves.toMatchObject({ user: { username: "lee" } });
    expect(s.audit.list({ limit: 50 }).some((a) => a.action === "login" && !a.ok)).toBe(true);
  }, 30_000);

  it("IP 제한은 10분이 지나면 풀린다", async () => {
    const s = createTestServices({ config: { mode: "multi" } });
    let now = Date.now();
    const auth = new AuthService(s.configService, s.userRepository, new AuditRepository(s.database), () => now);
    for (let i = 0; i < 10; i += 1) await expect(auth.login("ghost", "x", "10.0.0.70")).rejects.toThrow("올바르지 않습니다");
    await expect(auth.login("ghost", "x", "10.0.0.70")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    now += 10 * 60_000 + 1;
    await expect(auth.login("ghost", "x", "10.0.0.70")).rejects.toThrow("올바르지 않습니다");
  }, 30_000);
});

// -----------------------------------------------------------------------------

describe("API 키", () => {
  it("단일 모드: 키가 없으면 관리자, 틀린 키를 보내면 거부", () => {
    const s = authServices({ mode: "single" });
    expect(s.apiKeys.authenticate(null, "127.0.0.1").user.role).toBe("admin");
    expect(() => s.apiKeys.authenticate("lak_wrong", "127.0.0.1")).toThrow("올바르지 않습니다");
  });

  it("관리자를 일반 사용자로 강등하면 키 권한이 허용 범위로 줄고, 남는 범위가 없으면 폐기된다", async () => {
    const s = authServices({ gateway: { userAllowedScopes: ["agent:docs"] } });
    await s.auth.setupAdmin("관리자", "password-1234", "127.0.0.1");
    const boss = await addUser(s, "boss", "admin");
    const mixed = s.apiKeys.create(boss, { name: "혼합", scopes: ["agent:docs", "models:chat"] });
    const adminOnly = s.apiKeys.create(boss, { name: "관리자 전용", scopes: ["mcp:read"] });

    await s.users.update(s.admin, boss.id, { role: "user" });
    expect(s.userRepository.findApiKey(mixed.info.id)!.scopes).toEqual(["agent:docs"]);
    expect(s.userRepository.findApiKey(adminOnly.info.id)!.revokedAt).not.toBeNull();
    expect(s.apiKeys.authenticate(mixed.key, "10.0.0.5").scopes).toEqual(["agent:docs"]);
    expect(() => s.apiKeys.authenticate(adminOnly.key, "10.0.0.5")).toThrow("폐기");
    expect(s.audit.list({ limit: 10 }).some((a) => a.action === "api_key.restrict")).toBe(true);
  });

  it("일반 사용자의 키는 인증할 때도 현재 허용 범위로 걸러진다", async () => {
    const s = authServices({ gateway: { userAllowedScopes: ["agent:docs"] } });
    const kim = await addUser(s, "kim");
    // 예전 설정에서 발급된 넓은 키를 흉내 낸다.
    const { key, info } = s.apiKeys.create(kim, { name: "x", scopes: ["agent:docs"] });
    s.userRepository.updateApiKeyScopes(info.id, ["agent:docs", "models:chat"]);
    expect(s.apiKeys.authenticate(key, "10.0.0.5").scopes).toEqual(["agent:docs"]);
  });

  it("비활성화하면 그 사용자의 키를 모두 폐기한다", async () => {
    const s = authServices();
    const kim = await addUser(s, "kim");
    const { info } = s.apiKeys.create(kim, { name: "x", scopes: ["agent:docs"] });
    await s.users.update(s.admin, kim.id, { disabled: true });
    expect(s.userRepository.findApiKey(info.id)!.revokedAt).not.toBeNull();
  });
});

// -----------------------------------------------------------------------------

describe("설정 파일 실행 중 오류", () => {
  it("잘못 고치면 마지막 정상 값을 쓰고, 처음부터 잘못이면 오류", () => {
    const dir = tempDir("laa-jsonc-");
    const file = path.join(dir, "a.jsonc");
    const schema = z.object({ value: z.number() });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      fs.writeFileSync(file, "{ \"value\": 1 }");
      const cached = new CachedJsoncFile(file, schema);
      expect(cached.get().value).toBe(1);

      fs.writeFileSync(file, "{ \"value\": ");
      const later = new Date(Date.now() + 5_000);
      fs.utimesSync(file, later, later);
      expect(cached.get().value).toBe(1);
      expect(cached.get().value).toBe(1);
      expect(cached.lastError).not.toBeNull();
      // 같은 파일 상태에서는 로그를 한 번만 남긴다.
      expect(error).toHaveBeenCalledTimes(1);

      fs.writeFileSync(file, "{ \"value\": 2 }");
      const later2 = new Date(Date.now() + 10_000);
      fs.utimesSync(file, later2, later2);
      expect(cached.get().value).toBe(2);
      expect(cached.lastError).toBeNull();

      const broken = path.join(dir, "b.jsonc");
      fs.writeFileSync(broken, "{ \"value\": \"문자\" }");
      expect(() => new CachedJsoncFile(broken, schema).get()).toThrow("설정 값 오류");
    } finally {
      error.mockRestore();
    }
  });
});
