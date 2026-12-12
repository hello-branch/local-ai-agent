/**
 * 코드 리뷰 중간 등급 수정 회귀 테스트
 * =============================================================================
 *   B-2 localAdmin()은 활성 관리자만 고른다 (강등·비활성화된 admin 계정이 전체 권한으로 쓰이지 않게)
 *   C-4 UTF-16(BOM) 텍스트를 바이너리로 오판하지 않는다 (read_file 도우미·문서 파서)
 *   E-1 sharp·@napi-rs/canvas 지연 로드 – 차단되어도 이미지가 아닌 문서는 처리되고, 오류는 원인을 알려 준다
 *       llama-server 실행이 애플리케이션 제어로 막힌 것으로 보이면 안내를 덧붙인다
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseDocument } from "@/server/documents/parsers";
import { createLazyNativeLoader, isAppControlBlockError, NativeModuleError } from "@/server/native/native-module";
import { AuditRepository } from "@/server/repositories/audit-repository";
import { toAuthUser } from "@/server/repositories/user-repository";
import { APP_CONTROL_HINT, looksAppControlExitCode, looksAppControlSpawnError } from "@/server/runtime/llama-process";
import { ApiKeyService } from "@/server/services/api-key-service";
import { AuthService } from "@/server/services/auth-service";
import { UserService } from "@/server/services/user-service";
import { decodeText, looksBinary, readTextFile } from "@/server/tools/builtin/text-file";
import { createTestServices, tempDir } from "./helpers";

// 스마트 앱 컨트롤이 sharp 네이티브 파일을 막은 상황을 흉내 낸다.
// 문서 파서가 sharp를 정적으로 불러오면 위 parseDocument import부터 실패한다.
vi.mock("sharp", () => {
  throw new Error("An Application Control policy has blocked this file. (0x800711C7)");
});

// -----------------------------------------------------------------------------
// B-2
// -----------------------------------------------------------------------------

function authServices(mode: "single" | "multi") {
  const services = createTestServices({ config: { mode, gateway: { apiKeySha256: [] } } });
  const audit = new AuditRepository(services.database);
  const auth = new AuthService(services.configService, services.userRepository, audit);
  const apiKeys = new ApiKeyService(services.configService, services.userRepository, audit, auth);
  const users = new UserService(services.userRepository, audit, services.documentService);
  return { ...services, audit, auth, apiKeys, users };
}

describe("B-2 localAdmin은 활성 관리자만", () => {
  it("기본 admin을 비활성화하면 다른 활성 관리자를 쓴다", async () => {
    const s = authServices("multi");
    await s.auth.setupAdmin("관리자", "password-1234", "127.0.0.1");
    const defaultAdmin = s.userRepository.findByUsername("admin")!;
    const boss = await s.users.create(toAuthUser(defaultAdmin), {
      username: "boss",
      displayName: "boss",
      password: "password-1234",
      role: "admin",
      dailyTokenQuota: null,
    });
    await s.users.update(toAuthUser(boss), defaultAdmin.id, { disabled: true });
    expect(s.auth.localAdmin().username).toBe("boss");
  });

  it("기본 admin을 일반 사용자로 강등하면 화면 사용자(단일 모드)도 다른 관리자가 된다", async () => {
    const s = authServices("multi");
    await s.auth.setupAdmin("관리자", "password-1234", "127.0.0.1");
    const defaultAdmin = s.userRepository.findByUsername("admin")!;
    const boss = await s.users.create(toAuthUser(defaultAdmin), {
      username: "boss",
      displayName: "boss",
      password: "password-1234",
      role: "admin",
      dailyTokenQuota: null,
    });
    await s.users.update(toAuthUser(boss), defaultAdmin.id, { role: "user" });
    // 다중 → 단일로 전환
    const single = new AuthService(
      { get: () => ({ ...s.configService.get(), mode: "single" }) } as unknown as typeof s.configService,
      s.userRepository,
      s.audit,
    );
    const user = single.authenticate(null, "127.0.0.1");
    expect(user?.username).toBe("boss");
    expect(user?.role).toBe("admin");
  });

  it("설정 파일 키(gateway.apiKeySha256)도 비활성화된 admin 대신 활성 관리자로 인증된다", async () => {
    const { createHash } = await import("node:crypto");
    const key = "config-file-key-1234";
    const s = authServices("multi");
    await s.auth.setupAdmin("관리자", "password-1234", "127.0.0.1");
    const defaultAdmin = s.userRepository.findByUsername("admin")!;
    const boss = await s.users.create(toAuthUser(defaultAdmin), {
      username: "boss",
      displayName: "boss",
      password: "password-1234",
      role: "admin",
      dailyTokenQuota: null,
    });
    await s.users.update(toAuthUser(boss), defaultAdmin.id, { disabled: true });
    const apiKeys = new ApiKeyService(
      {
        get: () => {
          const config = s.configService.get();
          return { ...config, gateway: { ...config.gateway, apiKeySha256: [createHash("sha256").update(key).digest("hex")] } };
        },
      } as unknown as typeof s.configService,
      s.userRepository,
      s.audit,
      s.auth,
    );
    expect(apiKeys.authenticate(key, "10.0.0.1").user.username).toBe("boss");
  });

  it("활성 관리자가 하나도 없으면 강등·비활성 계정을 쓰지 않고 오류를 낸다", () => {
    const s = authServices("single");
    const admin = s.userRepository.findByUsername("admin")!;
    s.userRepository.update(admin.id, { disabled: true });
    expect(() => s.auth.localAdmin()).toThrow("관리자 계정이 없습니다");
    // 최초 설정은 비활성 admin을 다시 살려 비밀번호를 받는다 (reset:admin 흐름과 같은 규칙)
    expect(s.auth.needsSetup()).toBe(true);
  });

  it("비활성 admin만 남은 상태에서 최초 관리자 설정을 하면 admin이 다시 활성화된다", async () => {
    const s = authServices("multi");
    const admin = s.userRepository.findByUsername("admin")!;
    s.userRepository.update(admin.id, { disabled: true });
    const { user } = await s.auth.setupAdmin("관리자", "password-1234", "127.0.0.1");
    expect(user.username).toBe("admin");
    expect(s.auth.localAdmin().username).toBe("admin");
  });

  it("단일 모드 기본 동작은 그대로 admin", () => {
    const s = authServices("single");
    expect(s.auth.authenticate(null, "127.0.0.1")).toMatchObject({ username: "admin", role: "admin" });
  });
});

// -----------------------------------------------------------------------------
// C-4
// -----------------------------------------------------------------------------

const SAMPLE = "이름,값\r\nalpha,1\r\n한글,2\r\n";

function utf16le(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

function utf16be(text: string): Buffer {
  const le = Buffer.from(text, "utf16le");
  return Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(le).swap16()]);
}

describe("C-4 UTF-16(BOM) 텍스트", () => {
  it("BOM이 있는 UTF-16LE/BE는 바이너리가 아니고 올바르게 디코딩된다", () => {
    for (const [buffer, encoding] of [
      [utf16le(SAMPLE), "utf-16le"],
      [utf16be(SAMPLE), "utf-16be"],
    ] as const) {
      expect(looksBinary(buffer)).toBe(false);
      expect(decodeText(buffer)).toEqual({ text: SAMPLE, encoding });
    }
  });

  it("UTF-8 BOM은 제거하고, BOM 없는 NUL 바이트는 여전히 바이너리", () => {
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(SAMPLE, "utf8")]);
    expect(decodeText(withBom)).toEqual({ text: SAMPLE, encoding: "utf-8" });
    expect(looksBinary(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]))).toBe(true);
    expect(looksBinary(Buffer.from(SAMPLE, "utf16le"))).toBe(true); // BOM 없는 UTF-16은 판별하지 않음
  });

  it("readTextFile·문서 파서가 UTF-16 파일(.txt·.csv·.log)을 읽는다", async () => {
    const dir = tempDir();
    const files = {
      "notepad.txt": utf16le(SAMPLE),
      "out-file.log": utf16le(SAMPLE),
      "big-endian.csv": utf16be(SAMPLE),
    };
    for (const [name, data] of Object.entries(files)) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, data);
      expect((await readTextFile(file))?.text).toBe(SAMPLE);
      const parsed = await parseDocument(file, { minTextChars: 10, signal: new AbortController().signal });
      expect(parsed.pages).toEqual([{ pageNo: 1, text: SAMPLE, ocrSource: null }]);
    }
  });
});

// -----------------------------------------------------------------------------
// E-1
// -----------------------------------------------------------------------------

describe("E-1 네이티브 모듈 지연 로드", () => {
  it("sharp가 차단되어도 텍스트 문서는 처리되고, 이미지는 원인을 알리는 오류가 난다", async () => {
    const dir = tempDir();
    const text = path.join(dir, "memo.md");
    fs.writeFileSync(text, "# 제목\n본문");
    const parsed = await parseDocument(text, { minTextChars: 10, signal: new AbortController().signal });
    expect(parsed.pages[0]?.text).toContain("본문");

    const image = path.join(dir, "scan.png");
    fs.writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const failure = await parseDocument(image, { minTextChars: 10, signal: new AbortController().signal }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(NativeModuleError);
    expect((failure as NativeModuleError).blocked).toBe(true);
    expect((failure as Error).message).toContain("스마트 앱 컨트롤");
  });

  it("실패는 기억하지 않고 다시 시도하며, 성공한 모듈만 기억한다", async () => {
    let calls = 0;
    const importer = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("Cannot find module 'x'");
      return { value: calls };
    });
    const load = createLazyNativeLoader("테스트 모듈", "x.node", importer);
    const first = await load().catch((e: unknown) => e);
    expect(first).toBeInstanceOf(NativeModuleError);
    expect((first as NativeModuleError).blocked).toBe(false);
    expect((first as Error).message).toBe("테스트 모듈을(를) 불러오지 못했습니다: Cannot find module 'x'");
    expect(await load()).toEqual({ value: 2 });
    expect(await load()).toEqual({ value: 2 });
    expect(importer).toHaveBeenCalledTimes(2);
  });

  it("차단 판정: cause로 감싼 오류·ERR_DLOPEN_FAILED", async () => {
    const wrapped = new Error("import failed", { cause: new Error("An Application Control policy has blocked this file.") });
    expect(isAppControlBlockError(wrapped)).toBe(true);
    expect(isAppControlBlockError(new Error("Cannot find module 'sharp'"))).toBe(false);

    const dlopen = Object.assign(new Error("The specified module could not be found."), { code: "ERR_DLOPEN_FAILED" });
    const load = createLazyNativeLoader("테스트 모듈", "x.node", () => Promise.reject(dlopen));
    const error = (await load().catch((e: unknown) => e)) as NativeModuleError;
    expect(error.blocked).toBe(false);
    expect(error.message).toContain("차단일 수 있습니다");
  });

  it("llama-server 실행 차단으로 보이면 안내를 덧붙인다", () => {
    const unknown = Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN", errno: -4094 });
    expect(looksAppControlSpawnError(unknown)).toBe(true);
    const missing = Object.assign(new Error("spawn C:\\bin\\llama-server.exe ENOENT"), { code: "ENOENT" });
    expect(looksAppControlSpawnError(missing)).toBe(false);
    expect(looksAppControlExitCode(3221226536)).toBe(true); // 0xC0000428
    expect(looksAppControlExitCode(3236495362)).toBe(true); // 0xC0E90002 (스마트 앱 컨트롤 정책 위반)
    expect(looksAppControlExitCode(1)).toBe(false);
    expect(looksAppControlExitCode(null)).toBe(false);
    expect(APP_CONTROL_HINT).toContain("CodeIntegrity 이벤트 3077");
  });
});
