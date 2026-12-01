/**
 * 후속 수정 검증 – 외부 llama-server API 키·설정 이동·설정 파일 오류 경고·스트리밍 업로드
 * =============================================================================
 *   - 외부 서버 모드(manageProcess=false)에서는 설정의 externalApiKey를 Authorization으로 보낸다.
 *   - 상수였던 값(IP별 로그인 실패 제한·MCP 배치 상한·업로드 파일 수)의 설정 기본값이 예전 상수와 같다.
 *   - MCP 배치 상한은 설정 mcp.maxBatchSize를 따른다.
 *   - 설정 파일을 잘못 고치면 관리자 대시보드 운영 경고에 파일 경로·오류가 담긴다.
 *   - multipart 업로드를 흘려 읽어 임시 파일로 저장하고, 한도 초과 시 중단·임시 파일 정리
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { agentConfigSchema } from "@/shared/schemas/config";
import type { PluginInfo } from "@/shared/schemas/admin";
import { parseMultipartUpload } from "@/server/http/multipart-upload";
import { McpService, MAX_BATCH_SIZE } from "@/server/mcp/mcp-service";
import { LlamaCppCompletionProvider } from "@/server/providers/completion-provider";
import { LlamaCppEmbeddingProvider } from "@/server/providers/embedding-provider";
import { InferenceQueue } from "@/server/queue/inference-queue";
import { AuditRepository } from "@/server/repositories/audit-repository";
import { FileConfigRepository, InMemoryConfigRepository } from "@/server/repositories/config-repository";
import { InMemoryModelRepository } from "@/server/repositories/model-repository";
import { AuthService } from "@/server/services/auth-service";
import { CompletionService } from "@/server/services/completion-service";
import { ConfigService } from "@/server/services/config-service";
import { EmbeddingService } from "@/server/services/embedding-service";
import { ModelService } from "@/server/services/model-service";
import { OperationalWarningsService } from "@/server/services/operational-warnings-service";
import { RuntimeService } from "@/server/services/runtime-service";
import { createTestServices, tempDir } from "./helpers";

const MB = 1024 * 1024;

// -----------------------------------------------------------------------------

describe("외부 llama-server API 키", () => {
  function services(config: Record<string, unknown>) {
    const configService = new ConfigService(new InMemoryConfigRepository(config));
    const modelService = new ModelService(new InMemoryModelRepository([]), configService);
    const runtime = new RuntimeService(configService, modelService, new InferenceQueue(1));
    const embedding = new EmbeddingService(configService, modelService, new LlamaCppEmbeddingProvider(() => "http://127.0.0.1:1"));
    const completion = new CompletionService(configService, modelService, new LlamaCppCompletionProvider(() => "http://127.0.0.1:1"));
    return { runtime, embedding, completion };
  }

  it("외부 서버 모드에서는 설정의 externalApiKey를 돌려준다", () => {
    const s = services({
      runtime: { manageProcess: false, externalApiKey: "runtime-key" },
      embedding: { manageProcess: false, externalApiKey: "embedding-key" },
      completion: { manageProcess: false, externalApiKey: "completion-key" },
    });
    expect(s.runtime.apiKey).toBe("runtime-key");
    expect(s.embedding.apiKey).toBe("embedding-key");
    expect(s.completion.apiKey).toBe("completion-key");
  });

  it("외부 서버 모드라도 키를 설정하지 않으면 null (인증 없이 호출)", () => {
    const s = services({ runtime: { manageProcess: false }, embedding: { manageProcess: false }, completion: { manageProcess: false } });
    expect(s.runtime.apiKey).toBeNull();
    expect(s.embedding.apiKey).toBeNull();
    expect(s.completion.apiKey).toBeNull();
  });

  it("앱이 직접 띄우는 모드에서는 설정 키를 쓰지 않는다 (실행마다 만든 키만, 시작 전이면 null)", () => {
    const s = services({
      runtime: { manageProcess: true, externalApiKey: "ignored" },
      embedding: { manageProcess: true, externalApiKey: "ignored" },
      completion: { manageProcess: true, externalApiKey: "ignored" },
    });
    expect(s.runtime.apiKey).toBeNull();
    expect(s.embedding.apiKey).toBeNull();
    expect(s.completion.apiKey).toBeNull();
  });

  it("Provider는 외부 키를 Authorization: Bearer로 보낸다", async () => {
    const s = services({ embedding: { manageProcess: false, externalApiKey: "embedding-key" } });
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ data: [{ index: 0, embedding: [1, 0] }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const provider = new LlamaCppEmbeddingProvider(() => "http://127.0.0.1:1", () => s.embedding.apiKey);
      await provider.embed(["안녕"], new AbortController().signal).catch(() => undefined);
      expect(fetchMock).toHaveBeenCalled();
      const init = fetchMock.mock.calls[0]![1];
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer embedding-key");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("빈 문자열 키는 설정 오류로 거부한다", () => {
    expect(agentConfigSchema.safeParse({ runtime: { externalApiKey: "" } }).success).toBe(false);
  });
});

// -----------------------------------------------------------------------------

describe("상수 → 설정 이동 (기본값은 예전 상수와 같음)", () => {
  it("기본값", () => {
    const config = agentConfigSchema.parse({});
    expect(config.users.loginIpMaxFailures).toBe(10);
    expect(config.users.loginIpWindowMin).toBe(10);
    expect(config.mcp.maxBatchSize).toBe(20);
    expect(config.mcp.maxBatchSize).toBe(MAX_BATCH_SIZE);
    expect(config.rag.maxFilesPerUpload).toBe(10);
    expect(config.runtime.externalApiKey).toBeUndefined();
  });

  it("IP별 로그인 실패 제한은 설정 값을 따른다", async () => {
    const s = createTestServices({ config: { mode: "multi", users: { loginIpMaxFailures: 3, loginIpWindowMin: 1 } } });
    let now = Date.now();
    const auth = new AuthService(s.configService, s.userRepository, new AuditRepository(s.database), () => now);
    for (let i = 0; i < 3; i += 1) await expect(auth.login("ghost", "x", "10.0.0.80")).rejects.toThrow("올바르지 않습니다");
    await expect(auth.login("ghost", "x", "10.0.0.80")).rejects.toMatchObject({ code: "RATE_LIMITED", details: { retryAfterSec: 60 } });
    now += 60_000 + 1;
    await expect(auth.login("ghost", "x", "10.0.0.80")).rejects.toThrow("올바르지 않습니다");
  }, 30_000);

  it("MCP 배치 상한은 설정 mcp.maxBatchSize를 따른다", async () => {
    const { configService: base, toolService } = createTestServices();
    const configService = new ConfigService(new InMemoryConfigRepository({ ...base.get(), mcp: { maxBatchSize: 3 } }));
    const mcp = new McpService(configService, toolService);
    const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });
    const signal = new AbortController().signal;

    const rejected = await mcp.handle([ping(1), ping(2), ping(3), ping(4)], signal);
    expect(rejected).toHaveLength(1);
    expect(JSON.stringify(rejected[0])).toContain("최대 3개");
    expect(mcp.isOversizedBatch([ping(1), ping(2), ping(3), ping(4)])).toBe(true);

    const accepted = await mcp.handle([ping(1), ping(2), ping(3)], signal);
    expect(accepted).toHaveLength(3);
    expect(mcp.isOversizedBatch([ping(1), ping(2), ping(3)])).toBe(false);
  });
});

// -----------------------------------------------------------------------------

describe("관리자 대시보드 운영 경고", () => {
  const plugin = (id: string, status: PluginInfo["status"], error: string | null = null): PluginInfo => ({
    id,
    name: id,
    version: "1.0.0",
    description: "",
    author: null,
    status,
    error,
    hash: null,
    approvedAt: null,
    tools: [],
  });

  it("설정 파일을 잘못 고치면 파일 경로·오류·'마지막 정상 설정' 안내가 담긴다", () => {
    const dir = tempDir("laa-config-warn-");
    const file = path.join(dir, "agent.config.jsonc");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      fs.writeFileSync(file, "{ \"mode\": \"single\" }");
      const configService = new ConfigService(new FileConfigRepository(file));
      const warnings = new OperationalWarningsService(configService, { list: () => [] });
      expect(configService.get().mode).toBe("single");
      expect(warnings.list()).toEqual([]);

      fs.writeFileSync(file, "{ \"mode\": \"single\",\n  \"rag\": { \"topK\": ");
      const later = new Date(Date.now() + 5_000);
      fs.utimesSync(file, later, later);
      // 서비스는 마지막 정상 값으로 계속 동작한다.
      expect(configService.get().mode).toBe("single");
      const [warning] = warnings.list();
      expect(warning).toMatchObject({ kind: "config-file", severity: "error", filePath: file });
      expect(warning!.message.length).toBeGreaterThan(0);
      expect(warning!.status).toContain("마지막 정상 설정으로 동작 중");
    } finally {
      consoleError.mockRestore();
    }
  });

  it("플러그인 재승인 필요·오류도 경고로 모으고, 목록 오류가 나도 대시보드는 실패하지 않는다", () => {
    const configService = new ConfigService(new InMemoryConfigRepository({}));
    const warnings = new OperationalWarningsService(configService, {
      list: () => [plugin("ok", "enabled"), plugin("changed-one", "changed"), plugin("broken", "error", "plugin.json 형식 오류")],
    });
    const list = warnings.list();
    expect(list.map((w) => w.kind)).toEqual(["plugin-changed", "plugin-error"]);
    expect(list[1]!.message).toContain("plugin.json 형식 오류");

    const failing = new OperationalWarningsService(configService, {
      list: () => {
        throw new Error("읽기 실패");
      },
    });
    expect(failing.list()).toMatchObject([{ kind: "plugin-error", message: "읽기 실패" }]);
  });
});

// -----------------------------------------------------------------------------

describe("스트리밍 multipart 업로드", () => {
  /** 테스트용 multipart 요청 (undici가 FormData를 multipart 본문으로 직렬화) */
  function uploadRequest(collectionId: string, files: { name: string; content: string | Uint8Array<ArrayBuffer> }[]): Request {
    const form = new FormData();
    form.set("collectionId", collectionId);
    for (const file of files) form.append("files", new File([file.content], file.name));
    return new Request("http://localhost/api/documents", { method: "POST", body: form });
  }

  function setup(maxUploadMb = 1) {
    const s = createTestServices({ config: { rag: { maxUploadMb, maxFilesPerUpload: 2 } } });
    const collection = s.documentService.createCollection(s.admin, { name: "업로드", description: "", shared: false });
    const tmp = path.join(s.scratch, "tmp", "uploads");
    const options = () => {
      const { rag } = s.configService.get();
      return { tempDir: tmp, maxFileBytes: rag.maxUploadMb * MB, maxFiles: rag.maxFilesPerUpload, fileFieldName: "files" };
    };
    const tempFiles = () => (fs.existsSync(tmp) ? fs.readdirSync(tmp) : []);
    return { ...s, collection, tmp, options, tempFiles };
  }

  it("임시 파일 경로는 문서 폴더와 같은 데이터 폴더 아래 tmp/uploads", () => {
    const s = createTestServices();
    const paths = s.configService.getPaths();
    expect(paths.uploadTmpDir).toBe(path.join(path.dirname(paths.documentsDir), "tmp", "uploads"));
  });

  it("성공: 파일을 임시 파일로 받아 문서로 등록하고, 임시 파일은 남지 않는다 (한글 파일 이름 유지)", async () => {
    const s = setup();
    const upload = await parseMultipartUpload(
      uploadRequest(s.collection.id, [
        { name: "규정.md", content: "# 휴가 규정\n연차는 15일이다." },
        { name: "notes.txt", content: "메모" },
      ]),
      s.options(),
    );
    try {
      expect(upload.fields.collectionId).toBe(s.collection.id);
      expect(upload.files.map((f) => f.fileName)).toEqual(["규정.md", "notes.txt"]);
      expect(upload.files[0]!.size).toBe(Buffer.byteLength("# 휴가 규정\n연차는 15일이다."));

      const doc = await s.documentService.uploadFromFile(s.admin, s.collection.id, upload.files[0]!.fileName, upload.files[0]!.tempPath);
      expect(doc.fileName).toBe("규정.md");
      // 보관 폴더로 옮겨졌으므로 임시 파일은 없다.
      expect(fs.existsSync(upload.files[0]!.tempPath)).toBe(false);
      const stored = path.join(s.configService.getPaths().documentsDir, doc.id, "규정.md");
      expect(fs.readFileSync(stored, "utf8")).toContain("연차는 15일이다.");

      // 같은 내용은 중복으로 거부 (파일 해시를 흘려 읽어 계산)
      fs.writeFileSync(upload.files[1]!.tempPath, "# 휴가 규정\n연차는 15일이다.");
      await expect(
        s.documentService.uploadFromFile(s.admin, s.collection.id, "copy.md", upload.files[1]!.tempPath),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await upload.cleanup();
    }
    expect(s.tempFiles()).toEqual([]);
  });

  it("파일 1개가 한도를 넘으면 즉시 중단하고 임시 파일을 지운다", async () => {
    const s = setup(1);
    const big = new Uint8Array(MB + 10).fill(65);
    await expect(
      parseMultipartUpload(uploadRequest(s.collection.id, [{ name: "a.txt", content: "작은 파일" }, { name: "big.txt", content: big }]), s.options()),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: "파일이 너무 큽니다(최대 1MB)." });
    expect(s.tempFiles()).toEqual([]);
  });

  it("파일 수가 rag.maxFilesPerUpload를 넘으면 거부하고 임시 파일을 지운다", async () => {
    const s = setup();
    await expect(
      parseMultipartUpload(
        uploadRequest(s.collection.id, [
          { name: "1.txt", content: "하나" },
          { name: "2.txt", content: "둘" },
          { name: "3.txt", content: "셋" },
        ]),
        s.options(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: "한 번에 최대 2개 파일까지 올릴 수 있습니다." });
    expect(s.tempFiles()).toEqual([]);
  });

  it("Content-Length가 전체 한도를 넘으면 본문을 읽기 전에 거부한다", async () => {
    const s = setup(1);
    const request = new Request("http://localhost/api/documents", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(10 * MB) },
      body: "--x--",
    });
    await expect(parseMultipartUpload(request, s.options())).rejects.toThrow("업로드 요청이 너무 큽니다");
  });

  it("multipart가 아니면 형식 오류", async () => {
    const s = setup();
    const request = new Request("http://localhost/api/documents", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    await expect(parseMultipartUpload(request, s.options())).rejects.toThrow("multipart/form-data 형식으로");
  });

  it("업로드 도중 연결이 끊기면 임시 파일을 지운다", async () => {
    const s = setup();
    const boundary = "----laa-test-boundary";
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="cut.txt"\r\nContent-Type: text/plain\r\n\r\n일부 내용`,
          ),
        );
        // 나머지를 보내지 않고 끊는다.
        setTimeout(() => controller.error(new Error("연결 끊김")), 20);
      },
    });
    const request = new Request("http://localhost/api/documents", {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    await expect(parseMultipartUpload(request, s.options())).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(s.tempFiles()).toEqual([]);
  });

  it("검증 실패(형식) 시 uploadFromFile은 임시 파일을 남겨 두고, cleanup이 지운다", async () => {
    const s = setup();
    const upload = await parseMultipartUpload(uploadRequest(s.collection.id, [{ name: "x.exe", content: "MZ" }]), s.options());
    await expect(
      s.documentService.uploadFromFile(s.admin, s.collection.id, upload.files[0]!.fileName, upload.files[0]!.tempPath),
    ).rejects.toThrow("지원하지 않는 형식");
    expect(fs.existsSync(upload.files[0]!.tempPath)).toBe(true);
    await upload.cleanup();
    expect(s.tempFiles()).toEqual([]);
  });
});
