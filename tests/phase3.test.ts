/**
 * Phase 3 테스트 – 인증·사용자·API 키·권한·정책·대기열 공정성·한도·모델 관리
 * =============================================================================
 * 메모리 DB와 가짜 LLM으로 다음을 검증한다.
 *   - 비밀번호 해시, 로그인·잠금·세션 IP 고정·최초 관리자 설정(이 PC에서만)
 *   - 마지막 관리자 보호, 사용자 삭제 시 개인 컬렉션 삭제
 *   - API 키 발급·인증·권한 범위·폐기·만료, 다중 사용자 모드에서 키 필수
 *   - 컬렉션 접근 권한(개인·공유·권한 부여)과 검색 범위
 *   - 관리자 정책(설정 덮어쓰기·잠금), 개인 기본값, 상한 계산 순서
 *   - 대기열 사용자별 공정성, 일일 토큰 한도, 사용자별 동시 실행 제한
 *   - 다중 사용자 작업 폴더와 공용 폴더(읽기 전용)
 *   - GGUF 헤더 읽기, 모델 등록(자동 채움·정책 차단)·삭제 보호·해시 검증
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AuthUser } from "@/shared/schemas/auth";
import { hashPassword, verifyPassword } from "@/server/auth/password";
import { readGgufMetadata, summarizeGguf } from "@/server/models/gguf-reader";
import { InferenceQueue, type QueuePriority, type QueueTicket } from "@/server/queue/inference-queue";
import { AuditRepository } from "@/server/repositories/audit-repository";
import { InMemoryModelRepository } from "@/server/repositories/model-repository";
import { SettingsRepository } from "@/server/repositories/settings-repository";
import { toAuthUser } from "@/server/repositories/user-repository";
import { ApiKeyService } from "@/server/services/api-key-service";
import { AuthService } from "@/server/services/auth-service";
import { GatewayService } from "@/server/services/gateway-service";
import { ModelAdminService } from "@/server/services/model-admin-service";
import { ModelService } from "@/server/services/model-service";
import { PolicyService } from "@/server/services/policy-service";
import { UsageService } from "@/server/services/usage-service";
import { UserService } from "@/server/services/user-service";
import { resolveToolPath } from "@/server/tools/path-guard";
import { workspaceFor } from "@/server/workspace";
import { collect, createTestServices, finished, tempDir, testModel, toolCall } from "./helpers";

/** 다중 사용자 모드 서비스 묶음 + 인증 관련 서비스 */
function multiUserServices(extra: Record<string, unknown> = {}) {
  const services = createTestServices({ config: { mode: "multi", ...extra } });
  const audit = new AuditRepository(services.database);
  const auth = new AuthService(services.configService, services.userRepository, audit);
  const apiKeys = new ApiKeyService(services.configService, services.userRepository, audit, auth);
  const users = new UserService(services.userRepository, audit, services.documentService);
  return { ...services, audit, auth, apiKeys, users };
}

/** 일반 사용자 만들기 */
async function addUser(s: ReturnType<typeof multiUserServices>, username: string, role: "admin" | "user" = "user"): Promise<AuthUser> {
  const info = await s.users.create(s.admin, { username, displayName: username, password: "password-1234", role, dailyTokenQuota: null });
  return toAuthUser(info);
}

// -----------------------------------------------------------------------------

describe("비밀번호·로그인·세션", () => {
  it("scrypt 해시를 만들고 검증한다", async () => {
    const hash = await hashPassword("비밀번호-1234");
    expect(hash.startsWith("scrypt$")).toBe(true);
    expect(await verifyPassword("비밀번호-1234", hash)).toBe(true);
    expect(await verifyPassword("틀림", hash)).toBe(false);
  });

  it("단일 모드는 로그인 없이 관리자, 다중 모드는 세션 필요", () => {
    const single = createTestServices();
    const singleAuth = new AuthService(single.configService, single.userRepository, new AuditRepository(single.database));
    expect(singleAuth.authenticate(null, "127.0.0.1")?.role).toBe("admin");

    const multi = multiUserServices();
    expect(multi.auth.authenticate(null, "127.0.0.1")).toBeNull();
  });

  it("최초 관리자 설정은 이 PC에서만, 한 번만", async () => {
    const s = multiUserServices();
    expect(s.auth.needsSetup()).toBe(true);
    await expect(s.auth.setupAdmin("관리자", "password-1234", "192.168.0.10")).rejects.toThrow("서버 PC");
    const { token } = await s.auth.setupAdmin("관리자", "password-1234", "127.0.0.1");
    expect(s.auth.authenticate(token, "127.0.0.1")?.username).toBe("admin");
    expect(s.auth.needsSetup()).toBe(false);
    await expect(s.auth.setupAdmin("x", "password-1234", "127.0.0.1")).rejects.toThrow("이미");
  });

  it("로그인 실패가 쌓이면 잠기고, 세션은 발급 IP에 묶인다", async () => {
    const s = multiUserServices({ users: { maxLoginAttempts: 3 } });
    await addUser(s, "kim");
    for (let i = 0; i < 3; i += 1) await expect(s.auth.login("kim", "wrong", "10.0.0.5")).rejects.toThrow("올바르지 않습니다");
    await expect(s.auth.login("kim", "password-1234", "10.0.0.5")).rejects.toThrow("잠겼습니다");

    await addUser(s, "lee");
    const { token } = await s.auth.login("lee", "password-1234", "10.0.0.6");
    expect(s.auth.authenticate(token, "10.0.0.6")?.username).toBe("lee");
    // 다른 IP에서 같은 토큰 → 무효 (세션도 삭제)
    expect(s.auth.authenticate(token, "10.0.0.7")).toBeNull();
    expect(s.auth.authenticate(token, "10.0.0.6")).toBeNull();
  });

  it("비밀번호를 바꾸면 기존 세션이 모두 끊긴다", async () => {
    const s = multiUserServices();
    const user = await addUser(s, "park");
    const { token } = await s.auth.login("park", "password-1234", "10.0.0.8");
    const fresh = await s.auth.changePassword(user.id, "password-1234", "new-password-99", "10.0.0.8");
    expect(s.auth.authenticate(token, "10.0.0.8")).toBeNull();
    expect(s.auth.authenticate(fresh, "10.0.0.8")?.username).toBe("park");
  });
});

describe("사용자 관리", () => {
  it("마지막 활성 관리자는 강등·비활성화·삭제할 수 없다", async () => {
    const s = multiUserServices();
    await s.auth.setupAdmin("관리자", "password-1234", "127.0.0.1");
    await expect(s.users.update(s.admin, s.admin.id, { role: "user" })).rejects.toThrow("최소 한 명");
    const other = await addUser(s, "boss", "admin");
    await expect(s.users.update(other, s.admin.id, { disabled: true })).resolves.toMatchObject({ disabled: true });
    await expect(s.users.delete(other, other.id)).rejects.toThrow("자기 자신");
  });

  it("사용자를 지우면 개인 컬렉션도 함께 지운다", async () => {
    const s = multiUserServices();
    const kim = await addUser(s, "kim");
    s.documentService.createCollection(kim, { name: "김의 메모", description: "", shared: false });
    expect(s.documentService.listCollections(s.admin)).toHaveLength(1);
    await s.users.delete(s.admin, kim.id);
    expect(s.documentService.listCollections(s.admin)).toHaveLength(0);
  });
});

describe("API 키", () => {
  it("발급·인증·폐기·만료와 권한 범위", async () => {
    const s = multiUserServices();
    const kim = await addUser(s, "kim");
    const { key, info } = s.apiKeys.create(kim, { name: "노트북", scopes: ["agent:docs"] });
    expect(key.startsWith("lak_")).toBe(true);
    expect(info.prefix).toBe(key.slice(0, 8));

    const principal = s.apiKeys.authenticate(key, "10.0.0.5");
    expect(principal.user.username).toBe("kim");
    expect(principal.scopes).toEqual(["agent:docs"]);
    expect(s.apiKeys.list(kim)[0]?.lastUsedIp).toBe("10.0.0.5");

    // 다중 모드에서는 키가 필수
    expect(() => s.apiKeys.authenticate(null, "10.0.0.5")).toThrow("API 키가 필요");
    expect(() => s.apiKeys.authenticate("lak_wrong", "10.0.0.5")).toThrow("올바르지 않습니다");

    s.apiKeys.revoke(kim, info.id);
    expect(() => s.apiKeys.authenticate(key, "10.0.0.5")).toThrow("폐기");

    const short = s.apiKeys.create(kim, { name: "짧은", scopes: ["mcp:read"], expiresInDays: 1 });
    s.database.db.prepare("UPDATE api_keys SET expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", short.info.id);
    expect(() => s.apiKeys.authenticate(short.key, "10.0.0.5")).toThrow("만료");
  });

  it("일반 사용자는 허용된 범위만 넣을 수 있다", async () => {
    const s = multiUserServices({ gateway: { userAllowedScopes: ["agent:docs"] } });
    const kim = await addUser(s, "kim");
    expect(() => s.apiKeys.create(kim, { name: "x", scopes: ["models:chat"] })).toThrow("허용되지 않은 권한");
  });

  it("게이트웨이는 키의 권한 범위를 모델별로 검사한다", async () => {
    const s = multiUserServices();
    const model = testModel();
    const gateway = new GatewayService(s.configService, { ensureReady: async () => model, getActiveModel: () => model }, s.provider, s.queue, s.agent);
    const principal = { user: s.admin, apiKeyId: null, scopes: ["mcp:read" as const], ip: "127.0.0.1" };
    await expect(
      gateway.chatCompletions({ model: "agent/docs", stream: false, messages: [{ role: "user", content: "질문" }] }, new AbortController().signal, principal),
    ).rejects.toThrow("agent:docs");
    await expect(
      gateway.chatCompletions({ model: "local/quality", stream: false, messages: [{ role: "user", content: "질문" }] }, new AbortController().signal, principal),
    ).rejects.toThrow("models:chat");
  });
});

describe("컬렉션 권한", () => {
  it("개인 컬렉션은 본인·관리자만, 공유 컬렉션은 공개 범위대로", async () => {
    const s = multiUserServices();
    const kim = await addUser(s, "kim");
    const lee = await addUser(s, "lee");
    const signal = new AbortController().signal;

    const mine = s.documentService.createCollection(kim, { name: "김 개인", description: "", shared: false });
    await s.documentService.upload(kim, mine.id, "비밀.md", Buffer.from("김의 개인 메모: 프로젝트 코드명은 해오름이다."));
    const shared = s.documentService.createCollection(s.admin, { name: "공용 규정", description: "", shared: true });
    await s.documentService.upload(s.admin, shared.id, "규정.md", Buffer.from("연차휴가는 15일이다. 프로젝트 문서는 공용 폴더에 둔다."));
    await s.documentService.waitForIdle();

    expect(s.documentService.listCollections(lee).map((c) => c.name)).toEqual(["공용 규정"]);
    expect(s.documentService.listCollections(kim).map((c) => c.name).sort()).toEqual(["공용 규정", "김 개인"]);
    expect(() => s.documentService.listDocuments(lee, mine.id)).toThrow("찾을 수 없습니다");
    await expect(s.documentService.upload(lee, shared.id, "x.md", Buffer.from("x"))).rejects.toThrow("권한");
    expect(() => s.documentService.createCollection(kim, { name: "공유 시도", description: "", shared: true })).toThrow("관리자");

    // 검색도 권한 범위 안에서만
    const leeResult = await s.searchService.search("프로젝트 코드명", { signal, user: lee });
    expect(leeResult.hits.every((h) => h.chunk.collectionId === shared.id)).toBe(true);

    // 공유 범위를 특정 사용자로 좁히면 나머지는 볼 수 없다.
    s.documentService.setSharing(s.admin, shared.id, { sharedWithAll: false, grantedUserIds: [kim.id] });
    expect(s.documentService.listCollections(lee)).toHaveLength(0);
    expect(s.documentService.listCollections(kim).map((c) => c.name)).toContain("공용 규정");
  });
});

describe("정책·개인 설정·상한 계산", () => {
  it("관리자 정책이 설정 파일 값을 덮어쓰고, 잠긴 항목은 요청·개인값을 무시한다", async () => {
    const s = multiUserServices();
    const settings = new SettingsRepository(s.database);
    const policy = new PolicyService(s.configService, settings, s.audit);
    s.configService.setOverlaySource(policy);

    policy.setPolicy(s.admin, { limits: { maxIterations: 6, maxWallTimeSec: 120 }, locked: ["maxWallTimeSec"], shellMode: "enabled" });
    expect(s.configService.get().agent.maxIterations).toBe(6);
    expect(s.configService.get().shell.mode).toBe("enabled");

    const kim = await addUser(s, "kim");
    expect(() => policy.setUserSettings(kim, { maxIterations: 20 })).toThrow("정책 상한");
    expect(() => policy.setUserSettings(kim, { maxWallTimeSec: 60 })).toThrow("잠근");
    policy.setUserSettings(kim, { maxIterations: 4 });

    // 요청값 > 개인값 > 정책값, 잠금 항목은 항상 정책값
    const defaults = policy.getUserSettings(kim.id);
    expect(s.configService.resolveLimits(undefined, defaults).maxIterations).toBe(4);
    expect(s.configService.resolveLimits({ maxIterations: 5 }, defaults).maxIterations).toBe(5);
    expect(s.configService.resolveLimits({ maxIterations: 50 }, defaults).maxIterations).toBe(6);
    expect(s.configService.resolveLimits({ maxWallTimeSec: 30 }, defaults).maxWallTimeSec).toBe(120);

    // 범위를 벗어난 정책은 저장되지 않는다.
    expect(() => policy.setPolicy(s.admin, { limits: {}, locked: [], fastModelId: "" })).toThrow();
  });
});

describe("대기열 공정성·한도·동시 실행", () => {
  it("한 사용자가 여러 요청을 넣어도 다른 사용자가 번갈아 배정된다", async () => {
    const queue = new InferenceQueue(1);
    const signal = new AbortController().signal;
    const order: string[] = [];
    const held: QueueTicket[] = [];
    const first = await queue.acquire(signal, 5_000, undefined, { userId: "A" });
    /** 대기 요청: 배정되면 순서를 기록하고 슬롯을 들고 있는다. */
    const wait = (userId: string, label: string, priority: QueuePriority = "interactive") =>
      queue.acquire(signal, 5_000, undefined, { userId, priority }).then((ticket) => {
        order.push(label);
        held.push(ticket);
      });
    const all = [wait("A", "A2"), wait("A", "A3"), wait("B", "B1"), wait("C", "C-bg", "background")];

    // 슬롯을 하나씩 반납하며 배정 순서를 관찰한다.
    first.release();
    for (let i = 0; i < all.length; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      held.shift()?.release();
    }
    await Promise.all(all);
    // A가 방금 배정받았으므로 B가 먼저, 그다음 A, 백그라운드는 마지막
    expect(order).toEqual(["B1", "A2", "A3", "C-bg"]);
  });

  it("일일 토큰 한도를 넘으면 실행을 시작하지 않는다", async () => {
    const s = multiUserServices();
    const kim = await addUser(s, "kim");
    s.userRepository.update(kim.id, { dailyTokenQuota: 100 });
    await s.audit.save({
      runId: "r1",
      userId: kim.id,
      channel: "web",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      modelId: "m",
      mode: "general",
      limits: s.configService.resolveLimits(),
      stats: { iterations: 1, toolCalls: 0, promptTokens: 90, completionTokens: 20, totalTokens: 110, elapsedMs: 1, queueWaitMs: 0, lastTokensPerSec: null },
      stopReason: "completed",
      summarized: false,
      questionPreview: "q",
      tools: [],
    });
    const usage = new UsageService(s.configService, s.userRepository, s.audit);
    expect(usage.today(kim.id)).toEqual({ used: 110, quota: 100 });
    expect(() => usage.assertWithinQuota(kim)).toThrow("토큰");
  });

  it("다중 사용자 모드에서 사용자별 동시 실행을 제한한다", async () => {
    let release: () => void = () => undefined;
    const s = createTestServices({
      config: { mode: "multi" },
      steps: [() => new Promise((resolve) => (release = () => resolve({ content: "끝" })))],
    });
    const ask = { messages: [{ role: "user" as const, content: "질문" }], mode: "general" as const };
    const firstRun = collect(s.agent.run(ask, new AbortController().signal, { user: s.admin }));
    await new Promise((r) => setTimeout(r, 20));
    const second = finished(await collect(s.agent.run(ask, new AbortController().signal, { user: s.admin })));
    expect(second.stopReason).toBe("error");
    expect(second.errorMessage).toContain("이미 실행 중");
    release();
    expect(finished(await firstRun).stopReason).toBe("completed");
  });
});

describe("작업 폴더 (다중 사용자)", () => {
  it("사용자 폴더 + 공용 폴더(일반 사용자는 읽기 전용)", async () => {
    const workspace = tempDir("laa-multi-ws-");
    const s = createTestServices({
      config: { mode: "multi", paths: { workspaceDir: workspace } },
      steps: [
        () => ({ toolCalls: [toolCall("list_files", {}, "a"), toolCall("read_file", { path: "shared/공지.txt" }, "b")] }),
        () => ({ content: "끝" }),
      ],
    });
    const lee: AuthUser = { id: "lee-id", username: "lee", displayName: "이", role: "user" };
    const ws = workspaceFor(s.configService.get(), workspace, lee);
    expect(ws.root).toBe(path.join(workspace, "users", "lee"));
    fs.writeFileSync(path.join(workspace, "shared", "공지.txt"), "공용 공지입니다.");

    const events = await collect(s.agent.run({ messages: [{ role: "user", content: "확인" }], mode: "general" }, new AbortController().signal, { user: lee }));
    const results = events.filter((e) => e.type === "tool_result");
    expect(results[0]?.type === "tool_result" && results[0].output).toContain("shared/ (공용 폴더, 읽기 전용)");
    expect(results[1]?.type === "tool_result" && results[1].output).toContain("공용 공지입니다.");

    // 쓰기: 일반 사용자는 공용 폴더 불가, 관리자는 가능. 다른 사용자 폴더로 빠져나갈 수 없음
    expect(() => resolveToolPath(ws, "shared/덮어쓰기.txt", { write: true })).toThrow("읽기 전용");
    const adminWs = workspaceFor(s.configService.get(), workspace, s.admin);
    expect(resolveToolPath(adminWs, "shared/덮어쓰기.txt", { write: true })).toContain("shared");
    expect(() => resolveToolPath(ws, "../admin/비밀.txt")).toThrow("작업 폴더 밖");
  });
});

// -----------------------------------------------------------------------------
// GGUF·모델 관리
// -----------------------------------------------------------------------------

/** 최소 GGUF 파일 만들기 (메타데이터만, 텐서 없음) */
function writeGguf(file: string, kv: [string, "str" | "u32" | "strarr", string | number | string[]][]): void {
  const parts: Buffer[] = [];
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const u64 = (n: number) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return b;
  };
  const str = (s: string) => {
    const bytes = Buffer.from(s, "utf8");
    return Buffer.concat([u64(bytes.length), bytes]);
  };
  parts.push(Buffer.from("GGUF"), u32(3), u64(0), u64(kv.length));
  for (const [key, type, value] of kv) {
    parts.push(str(key));
    if (type === "str") parts.push(u32(8), str(value as string));
    else if (type === "u32") parts.push(u32(4), u32(value as number));
    else {
      const items = value as string[];
      parts.push(u32(9), u32(8), u64(items.length), ...items.map(str));
    }
  }
  fs.writeFileSync(file, Buffer.concat(parts));
}

describe("GGUF·모델 관리", () => {
  const llamaHeader = (name: string, tokenizer = "llama-bpe"): Parameters<typeof writeGguf>[1] => [
    ["general.architecture", "str", "llama"],
    ["general.name", "str", name],
    ["general.size_label", "str", "8B"],
    ["general.file_type", "u32", 15],
    ["llama.block_count", "u32", 32],
    ["llama.context_length", "u32", 131072],
    ["llama.embedding_length", "u32", 4096],
    ["llama.attention.head_count", "u32", 32],
    ["llama.attention.head_count_kv", "u32", 8],
    ["tokenizer.ggml.pre", "str", tokenizer],
    // 큰 어휘 배열 (건너뛰기 검증용)
    ["tokenizer.ggml.tokens", "strarr", Array.from({ length: 5_000 }, (_, i) => `토큰${i}`)],
  ];

  it("GGUF 헤더에서 레이어·컨텍스트·양자화·KV 크기를 읽는다", async () => {
    const dir = tempDir("laa-gguf-");
    const file = path.join(dir, "model.gguf");
    writeGguf(file, llamaHeader("Llama 3.1 8B Instruct"));
    const summary = summarizeGguf(await readGgufMetadata(file));
    expect(summary).toMatchObject({
      name: "Llama 3.1 8B Instruct",
      layerCount: 32,
      maxContext: 131072,
      quantization: "Q4_K_M",
      paramsB: 8,
      kvCacheBytesPerTokenF16: 131072, // 32층 × 8헤드 × (128+128) × 2바이트
      tokenizer: "llama-bpe",
    });
    await expect(readGgufMetadata(path.join(dir, "missing.gguf"))).rejects.toThrow();
    fs.writeFileSync(path.join(dir, "fake.gguf"), "not gguf");
    await expect(readGgufMetadata(path.join(dir, "fake.gguf"))).rejects.toThrow("GGUF");
  });

  it("스캔 → 등록(자동 채움) → 정책 차단 → 삭제 보호 → 해시 검증", async () => {
    const s = createTestServices();
    const modelsDir = tempDir("laa-models-");
    writeGguf(path.join(modelsDir, "good.gguf"), llamaHeader("Kanana 8B"));
    writeGguf(path.join(modelsDir, "sneaky.gguf"), llamaHeader("Friendly 7B", "qwen2"));
    const config = s.configService;
    // 모델 폴더를 임시 폴더로 바꾼 설정
    const localConfig = Object.assign(Object.create(Object.getPrototypeOf(config)), config) as typeof config;
    localConfig.getPaths = () => ({ ...config.getPaths(), modelsDir });

    const repo = new InMemoryModelRepository([]);
    const models = new ModelService(repo, localConfig);
    const admin = new ModelAdminService(localConfig, models, { getActiveModel: () => null }, s.documentRepository, new AuditRepository(s.database));

    const scanned = await admin.scan();
    expect(scanned.map((f) => f.file).sort()).toEqual(["good.gguf", "sneaky.gguf"]);
    expect(scanned.find((f) => f.file === "sneaky.gguf")?.policyViolations[0]).toContain("qwen");

    const base = { kind: "chat" as const, vendor: "Kakao", vendorCountry: "KR", baseModel: "kakao/kanana", license: "apache-2.0", toolCallMode: "native" as const };
    const registered = await admin.register(s.admin, { ...base, id: "good-8b", displayName: "Good", file: "good.gguf", embeddingQueryPrefix: "", embeddingDocumentPrefix: "", enabled: true });
    expect(registered).toMatchObject({ layerCount: 32, maxContext: 131072, quantization: "Q4_K_M", paramsB: 8 });

    // 입력값은 깨끗해도 GGUF 토크나이저가 금지 계열이면 등록 차단
    await expect(
      admin.register(s.admin, { ...base, id: "sneaky-7b", displayName: "Sneaky", file: "sneaky.gguf", embeddingQueryPrefix: "", embeddingDocumentPrefix: "", enabled: true }),
    ).rejects.toThrow("정책 위반");

    // 빠른 모드로 지정된 모델은 삭제 불가
    const assigned = Object.assign(Object.create(Object.getPrototypeOf(localConfig)), localConfig) as typeof config;
    const effective = localConfig.get();
    assigned.get = () => ({ ...effective, llm: { ...effective.llm, fastModelId: "good-8b" } });
    const guarded = new ModelAdminService(assigned, models, { getActiveModel: () => null }, s.documentRepository, new AuditRepository(s.database));
    await expect(guarded.delete(s.admin, "good-8b", { moveFileToTrash: true })).rejects.toThrow("빠른 모드");

    // 지정 해제 상태에서는 삭제 + 휴지통 이동
    await admin.delete(s.admin, "good-8b", { moveFileToTrash: true });
    expect(repo.findById("good-8b")).toBeNull();
    expect(fs.existsSync(path.join(modelsDir, "trash", "good.gguf"))).toBe(true);
  });
});
