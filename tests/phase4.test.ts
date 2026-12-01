/**
 * Phase 4 테스트 – 컨텍스트 요약, PPTX 보강, OCR 기울기 보정·VLM 보정, 자동완성, 플러그인, 평가, 업데이트 패키지
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { zipSync, strToU8 } from "fflate";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  applyCompression,
  COMPRESSED_PREFIX,
  HISTORY_SUMMARY_PREFIX,
  planCompression,
  RECALL_TOOL_NAME,
  ToolResultArchive,
} from "@/server/agent/context-compressor";
import { AppDatabase } from "@/server/db/database";
import { estimateSkewAngle } from "@/server/documents/ocr/deskew";
import { parsePptx } from "@/server/documents/parsers/pptx-parser";
import { loadEvalCases, normalizeAnswer, scoreCase, type EvalCase } from "@/server/eval/eval-cases";
import type { ChatMessage } from "@/server/llm/types";
import { parametersToZod, pluginManifestSchema, renderArgs } from "@/server/plugins/plugin-manifest";
import { isHostAllowed } from "@/server/plugins/plugin-runner";
import type { CompletionProvider } from "@/server/providers/completion-provider";
import type { LlmProvider } from "@/server/providers/llm-provider";
import { InferenceQueue } from "@/server/queue/inference-queue";
import { AuditRepository } from "@/server/repositories/audit-repository";
import { InMemoryConfigRepository } from "@/server/repositories/config-repository";
import { InMemoryModelRepository } from "@/server/repositories/model-repository";
import { SettingsRepository } from "@/server/repositories/settings-repository";
import { CompletionService, fitInfillContext } from "@/server/services/completion-service";
import { ConfigService } from "@/server/services/config-service";
import { summarize } from "@/server/services/eval-service";
import { ModelService } from "@/server/services/model-service";
import { OcrCorrectionService, textSimilarity } from "@/server/services/ocr-correction-service";
import { hashDirectory, PluginService } from "@/server/services/plugin-service";
import { ToolService } from "@/server/services/tool-service";
import { collect, createTestServices, FakeOcrEngine, finished, tempDir, toolCall } from "./helpers";

// =============================================================================
// ① 컨텍스트 요약 압축
// =============================================================================

describe("컨텍스트 요약 압축", () => {
  const long = (label: string) => `${label} ` + "가나다라마바사 아자차카타파하 ".repeat(120);

  it("오래된 대화와 Tool 결과를 고르고, 최근 것은 남긴다", () => {
    const history: ChatMessage[] = [
      { role: "user", content: long("첫 질문") },
      { role: "assistant", content: long("첫 답변") },
      { role: "user", content: "두 번째 질문" },
      { role: "assistant", content: "두 번째 답변" },
    ];
    const work: ChatMessage[] = [
      { role: "user", content: "이번 질문" },
      { role: "assistant", content: null, tool_calls: [toolCall("read_file", { path: "a" }, "c1")] },
      { role: "tool", tool_call_id: "c1", name: "read_file", content: long("파일 A") },
      { role: "tool", tool_call_id: "c2", name: "read_file", content: long("파일 B") },
      { role: "tool", tool_call_id: "c3", name: "read_file", content: long("파일 C") },
    ];
    const archive = new ToolResultArchive();
    const plan = planCompression(
      history,
      work,
      { keepRecentToolResults: 2, keepRecentTurns: 1, summaryMaxTokens: 600, minSavingsTokens: 100 },
      archive,
    );
    expect(plan).not.toBeNull();
    expect(plan!.historyToSummarize).toHaveLength(2);
    expect(plan!.keptHistory).toHaveLength(2);
    // 최근 2개(B, C)는 남기고 A만 요약 대상
    expect(plan!.toolTargets.map((t) => t.index)).toEqual([2]);
    expect(plan!.toolTargets[0]!.ref).toBe("R1");

    const applied = applyCompression(
      history,
      work,
      plan!,
      { conversation: "사용자가 첫 질문을 했고 답했다.", results: [{ ref: "R1", summary: "파일 A의 핵심 요약 [1]" }] },
      archive,
      true,
    );
    expect(applied.history[0]!.content).toContain(HISTORY_SUMMARY_PREFIX);
    expect(applied.history).toHaveLength(4);
    expect(applied.work[2]!.content).toContain(`${COMPRESSED_PREFIX} R1]`);
    expect(applied.work[2]!.content).toContain(RECALL_TOOL_NAME);
    expect(archive.get("r1")?.content).toContain("파일 A");
  });

  it("줄일 양이 적으면 요약하지 않는다", () => {
    const plan = planCompression(
      [],
      [{ role: "user", content: "짧은 질문" }],
      { keepRecentToolResults: 2, keepRecentTurns: 1, summaryMaxTokens: 600, minSavingsTokens: 400 },
      new ToolResultArchive(),
    );
    expect(plan).toBeNull();
  });

  it("Agent 실행 중 컨텍스트가 넘치면 이전 대화를 요약하고 이어서 진행한다", async () => {
    const big = "업무 보고서 내용 ".repeat(400);
    const isCompression = (r: { jsonSchema?: unknown }) => Boolean(r.jsonSchema && JSON.stringify(r.jsonSchema).includes("conversation"));
    const { agent, provider } = createTestServices({
      config: { llm: { contextSize: 4_096 }, context: { triggerRatio: 0.5, minSavingsTokens: 100 } },
      // 요청 내용에 따라 응답: 요약 요청 → 요약 JSON / 아직 Tool 결과 없음 → 계산기 호출 / 그 밖 → 최종 답변
      steps: [
        (request) =>
          isCompression(request)
            ? { content: JSON.stringify({ conversation: "사용자가 업무 보고서를 공유했고 Agent가 확인했다.", results: [] }) }
            : request.messages.some((m) => m.role === "tool")
              ? { content: "최종 답변입니다." }
              : { toolCalls: [toolCall("calculator", { expression: "1+1" }, "c1")] },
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
        },
        new AbortController().signal,
      ),
    );
    expect(finished(events).stopReason).toBe("completed");
    expect(provider.requests.filter(isCompression)).toHaveLength(1);
    expect(events.some((e) => e.type === "warning" && e.message.includes("이전 대화"))).toBe(true);
    // 요약 뒤 호출에는 큰 원문 대신 요약 메시지가 들어간다.
    const after = provider.requests.at(-1)!;
    expect(after.messages.some((m) => typeof m.content === "string" && m.content.startsWith(HISTORY_SUMMARY_PREFIX))).toBe(true);
    expect(after.messages.some((m) => m.content === big)).toBe(false);
  });
});

// =============================================================================
// ② PPTX 보강
// =============================================================================

describe("PPTX 파서", () => {
  it("실제 슬라이드 순서·제목·표·발표자 노트를 읽는다", async () => {
    const slide = (title: string, body: string, extra = "", hidden = false) =>
      `<p:sld xmlns:p="p" xmlns:a="a"${hidden ? ' show="0"' : ""}><p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>99</a:t></a:r></a:p></p:txBody></p:sp>
        ${extra}</p:spTree></p:cSld></p:sld>`;
    const table = `<p:graphicFrame><a:graphic><a:graphicData><a:tbl>
        <a:tr><a:tc><a:txBody><a:p><a:r><a:t>구분</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>일수</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
        <a:tr><a:tc><a:txBody><a:p><a:r><a:t>본인 결혼</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>5일</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
      </a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
    const notes = `<p:notes xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr></p:sp>
        <p:sp><p:nvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>발표할 때 경조사 표를 강조</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld></p:notes>`;
    // 파일 번호는 slide1, slide2이지만 보이는 순서는 slide2 → slide1
    const zip = zipSync({
      "ppt/presentation.xml": strToU8(`<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`),
      "ppt/_rels/presentation.xml.rels": strToU8(
        `<Relationships><Relationship Id="rId2" Type="http://x/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="http://x/relationships/slide" Target="slides/slide2.xml"/></Relationships>`,
      ),
      "ppt/slides/slide1.xml": strToU8(slide("경조사 휴가", "아래 표 참고", table)),
      "ppt/slides/slide2.xml": strToU8(slide("인사 규정 개요", "연차는 15일", "", true)),
      "ppt/slides/_rels/slide1.xml.rels": strToU8(
        `<Relationships><Relationship Id="rId1" Type="http://x/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
      ),
      "ppt/notesSlides/notesSlide1.xml": strToU8(notes),
    });
    const dir = tempDir();
    const file = path.join(dir, "deck.pptx");
    fs.writeFileSync(file, zip);
    const { pages } = await parsePptx(file);

    expect(pages).toHaveLength(2);
    expect(pages[0]!.text).toContain("# 슬라이드 1: 인사 규정 개요 (숨김)");
    expect(pages[1]!.text).toContain("# 슬라이드 2: 경조사 휴가");
    expect(pages[1]!.text).toContain("| 본인 결혼 | 5일 |");
    expect(pages[1]!.text).toContain("## 발표자 노트");
    expect(pages[1]!.text).toContain("경조사 표를 강조");
    // 슬라이드 번호 자리표시자는 제외
    expect(pages[1]!.text).not.toContain("99");
  });
});

// =============================================================================
// ③ OCR 기울기 보정 · VLM 보정
// =============================================================================

/** 가로 막대(글줄 흉내)가 그려진 흰 페이지를 rot도 돌린 흑백 픽셀 */
async function skewedPage(rot: number) {
  const w = 900;
  const h = 1200;
  const rects = Array.from({ length: 20 }, (_, i) => `<rect x="80" y="${80 + i * 50}" width="${600 + (i % 3) * 60}" height="14" fill="black"/>`).join("");
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="white"/>${rects}</svg>`);
  const img = await sharp(svg).rotate(rot, { background: "#ffffff" }).grayscale().raw().toBuffer({ resolveWithObject: true });
  return { pixels: new Uint8Array(img.data), width: img.info.width, height: img.info.height };
}

describe("OCR 기울기 추정", () => {
  it.each([0, 3, -5, 8])("%d° 기운 페이지의 각도를 0.5° 이내로 찾는다", async (rot) => {
    const page = await skewedPage(rot);
    const angle = estimateSkewAngle(page.pixels, page.width, page.height, 10);
    expect(Math.abs(angle - rot)).toBeLessThanOrEqual(0.5);
  });

  it("글자가 거의 없는 페이지는 0°", () => {
    expect(estimateSkewAngle(new Uint8Array(100 * 100).fill(255), 100, 100, 10)).toBe(0);
  });
});

/** VLM 응답을 흉내 내는 가짜 공급자 (forwardChatCompletion만 사용) */
function fakeVisionProvider(text: string): LlmProvider & { bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  return {
    bodies,
    chat: async () => ({ content: "", toolCalls: [], finishReason: "stop", usage: { promptTokens: 0, completionTokens: 0, estimated: true }, tokensPerSec: null }),
    forwardChatCompletion: async (body) => {
      bodies.push(body);
      return Response.json({ choices: [{ message: { content: text } }] });
    },
    health: async () => true,
  };
}

describe("OCR VLM 보정", () => {
  const blankPng = () => sharp({ create: { width: 200, height: 100, channels: 3, background: "#ffffff" } }).png().toBuffer();

  it("유사도: 띄어쓰기·쉼표 차이는 무시하고, 다른 글은 낮다", () => {
    expect(textSimilarity("연차휴가는 15일이다.", "연차 휴가는 15일 이다")).toBe(1);
    expect(textSimilarity("연차휴가는 15일이다", "출장비는 2만원")).toBeLessThan(0.3);
    expect(textSimilarity("", "abc")).toBe(0);
  });

  async function setup(vlmText: string) {
    const services = createTestServices({
      ocr: new FakeOcrEngine({ text: "연차휴가는 15일이다 흐릿", confidence: 40 }),
      config: { ocr: { vlm: { enabled: true, minIdleSec: 0 } } },
    });
    const { admin, documentService, documentRepository, configService, queue } = services;
    const { id } = documentService.createCollection(admin, { name: "스캔", description: "", shared: false });
    const doc = await documentService.upload(admin, id, "scan.png", await blankPng());
    await documentService.waitForIdle();
    const provider = fakeVisionProvider(vlmText);
    const correction = new OcrCorrectionService(configService, { supportsVision: () => true }, provider, queue, documentRepository, documentService);
    return { ...services, doc, provider, correction };
  }

  it("두 결과가 비슷하면 VLM 결과를 자동 채택하고 검토 필요를 해제한다", async () => {
    const { correction, documentRepository, documentService, doc, provider } = await setup("연차휴가는 15일이다");
    expect(documentRepository.countVlm().pending).toBe(1);
    expect(await correction.runOnce(true)).toBe(1);
    await documentService.waitForIdle();
    const [page] = documentRepository.getPages(doc.id);
    expect(page!.vlmStatus).toBe("accepted");
    expect(page!.source).toBe("vlm");
    expect(page!.needsReview).toBe(false);
    expect(page!.text).toBe("연차휴가는 15일이다");
    // 이미지가 data URL로 전달됨
    expect(JSON.stringify(provider.bodies[0])).toContain("data:image/jpeg;base64,");
  });

  it("두 결과가 다르면 후보로만 저장하고 검토 필요를 유지한다", async () => {
    const { correction, documentRepository, doc } = await setup("전혀 다른 내용의 문서입니다");
    await correction.runOnce(true);
    const [page] = documentRepository.getPages(doc.id);
    expect(page!.vlmStatus).toBe("done");
    expect(page!.needsReview).toBe(true);
    expect(page!.vlmText).toBe("전혀 다른 내용의 문서입니다");
    expect(documentRepository.countVlm()).toMatchObject({ pending: 0, done: 1 });
  });

  it("모델이 이미지 입력을 지원하지 않으면 실행하지 않는다", async () => {
    const { configService, queue, documentRepository, documentService } = await setup("x");
    const correction = new OcrCorrectionService(configService, { supportsVision: () => false }, fakeVisionProvider("x"), queue, documentRepository, documentService);
    expect(correction.unavailableReason()).toContain("이미지 입력");
    expect(await correction.runOnce(true)).toBe(0);
  });
});

// =============================================================================
// ④ IDE 코드 자동완성
// =============================================================================

describe("코드 자동완성", () => {
  it("앞뒤 코드를 컨텍스트에 맞게 커서 가까운 쪽만 남긴다", () => {
    const prefix = Array.from({ length: 500 }, (_, i) => `line${i}`).join("\n") + "\nconst x = ";
    const suffix = ";\n" + Array.from({ length: 500 }, (_, i) => `after${i}`).join("\n");
    const fitted = fitInfillContext(prefix, suffix, 200);
    expect(fitted.prefix.endsWith("const x = ")).toBe(true);
    expect(fitted.suffix.startsWith(";\n")).toBe(true);
    expect(fitted.prefix.length + fitted.suffix.length).toBeLessThanOrEqual(200 * 3);
    // 줄 중간에서 잘리지 않음
    expect(fitted.prefix.startsWith("line")).toBe(true);
  });

  function completionService(provider: CompletionProvider, extra: Record<string, unknown> = {}) {
    const config = new ConfigService(
      new InMemoryConfigRepository({ completion: { enabled: true, manageProcess: false, maxQueueWaitMs: 50, ...extra } }),
    );
    return new CompletionService(config, new ModelService(new InMemoryModelRepository([]), config), provider);
  }

  it("FIM 요청을 공급자에 전달하고 결과를 돌려준다", async () => {
    const calls: { prefix: string; suffix: string; maxTokens: number }[] = [];
    const service = completionService({
      infill: async (request) => {
        calls.push(request);
        return { text: "a + b", promptTokens: 20, completionTokens: 3, finishReason: "stop" };
      },
    });
    const result = await service.complete({ prompt: "function add(a, b) {\n  return ", suffix: "\n}", maxTokens: 999 }, new AbortController().signal);
    expect(result).toMatchObject({ text: "a + b", skipped: null, completionTokens: 3 });
    // 최대 토큰은 설정값(64)으로 잘림
    expect(calls[0]!.maxTokens).toBe(64);
  });

  it("대기열이 바쁘면 기다리지 않고 빈 결과(busy)를 돌려준다", async () => {
    let release: () => void = () => undefined;
    const service = completionService({
      infill: () =>
        new Promise((resolve) => {
          release = () => resolve({ text: "느린 결과", promptTokens: 1, completionTokens: 1, finishReason: "stop" });
        }),
    });
    const first = service.complete({ prompt: "a", suffix: "" }, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 5));
    const second = await service.complete({ prompt: "b", suffix: "" }, new AbortController().signal);
    expect(second.skipped).toBe("busy");
    release();
    expect((await first).text).toBe("느린 결과");
  });

  it("꺼져 있으면 오류", async () => {
    const service = completionService({ infill: async () => ({ text: "", promptTokens: 0, completionTokens: 0, finishReason: "stop" }) }, { enabled: false });
    await expect(service.complete({ prompt: "a", suffix: "" }, new AbortController().signal)).rejects.toThrow("꺼져");
  });
});

// =============================================================================
// ⑤ 플러그인 Tool
// =============================================================================

describe("플러그인 Tool", () => {
  it("매니페스트 검증과 인자 스키마 변환", () => {
    const bad = pluginManifestSchema.safeParse({ id: "Bad ID", name: "x", version: "1", tools: [] });
    expect(bad.success).toBe(false);
    const schema = parametersToZod({
      type: "object",
      properties: { from: { type: "string", minLength: 10 }, days: { type: "integer", minimum: 1 }, mode: { type: "string", enum: ["a", "b"] } },
      required: ["from"],
    });
    expect(schema.safeParse({ from: "2026-01-01", days: 3, mode: "a" }).success).toBe(true);
    expect(schema.safeParse({ from: "short" }).success).toBe(false);
    expect(schema.safeParse({ from: "2026-01-01", unknown: 1 }).success).toBe(false);
    expect(renderArgs(["--from", "{{from}}", "x{{ days }}"], { from: "2026", days: 3 })).toEqual(["--from", "2026", "x3"]);
    expect(isHostAllowed("http://10.0.0.5:8080/api", ["10.0.0.5:8080"])).toBe(true);
    expect(isHostAllowed("http://evil.example/api", ["10.0.0.5"])).toBe(false);
  });

  function setupPlugins(pluginsDir: string) {
    const config = new ConfigService(new InMemoryConfigRepository({ plugins: { dir: pluginsDir } }));
    const database = new AppDatabase(":memory:");
    const settings = new SettingsRepository(database);
    const audit = new AuditRepository(database);
    const plugins = new PluginService(config, settings, audit);
    const { admin, documentService, searchService } = createTestServices();
    const tools = new ToolService(config, { search: searchService, documents: documentService }, plugins);
    return { plugins, tools, admin, audit };
  }

  it("예제 플러그인: 승인 전에는 쓰이지 않고, 승인하면 Tool로 실행되며, 파일이 바뀌면 재승인이 필요하다", async () => {
    // 저장소의 예제 플러그인을 임시 폴더로 복사해 검사
    const dir = tempDir();
    fs.cpSync(path.resolve("plugins/business-days"), path.join(dir, "business-days"), { recursive: true });
    const { plugins, tools, admin, audit } = setupPlugins(dir);

    const scanned = plugins.scan();
    expect(scanned).toHaveLength(1);
    expect(scanned[0]!.status).toBe("disabled");
    expect(tools.getToolsForMode("general").some((t) => t.name === "count_business_days")).toBe(false);

    plugins.setEnabled(admin, "business-days", true);
    expect(plugins.list()[0]!.status).toBe("enabled");
    expect(tools.getToolsForMode("general").some((t) => t.name === "count_business_days")).toBe(true);
    // 업무 모드에 없는 곳에는 안 나옴
    expect(tools.getToolsForMode("docs").some((t) => t.name === "count_business_days")).toBe(false);
    expect(audit.list({ limit: 10 }).some((a) => a.action === "plugin.enable")).toBe(true);

    // 실제 실행: 2026-03-02(월) ~ 2026-03-06(금) = 5영업일, 3/1 삼일절은 일요일이라 제외 대상 아님
    const result = await tools.execute(
      tools.getToolsForMode("general"),
      "count_business_days",
      JSON.stringify({ from: "2026-03-02", to: "2026-03-06" }),
      { signal: new AbortController().signal, channel: "web", user: admin, collectionIds: null, citations: new (await import("@/server/agent/citation-registry")).CitationRegistry() },
    );
    expect(result.ok).toBe(true);
    expect(result.output).toContain("영업일 수: 5일");

    // 잘못된 날짜 → 플러그인 오류가 모델에게 전달됨
    const failed = await tools.execute(
      tools.getToolsForMode("general"),
      "count_business_days",
      JSON.stringify({ from: "2026-02-30", to: "2026-03-06" }),
      { signal: new AbortController().signal, channel: "web", user: admin, collectionIds: null, citations: new (await import("@/server/agent/citation-registry")).CitationRegistry() },
    );
    expect(failed.ok).toBe(false);
    expect(failed.output).toContain("존재하지 않습니다");

    // 데이터 파일을 고치면 해시가 바뀌어 사용 중지
    const before = hashDirectory(path.join(dir, "business-days"));
    fs.appendFileSync(path.join(dir, "business-days", "holidays.json"), "\n");
    expect(hashDirectory(path.join(dir, "business-days"))).not.toBe(before);
    plugins.scan();
    expect(plugins.list()[0]!.status).toBe("changed");
    expect(tools.getToolsForMode("general").some((t) => t.name === "count_business_days")).toBe(false);
  });

  it("기본 Tool과 이름이 겹치거나 폴더 밖 실행 파일을 가리키면 오류", () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, "clash"));
    fs.writeFileSync(path.join(dir, "clash", "run.mjs"), "process.stdout.write('x')");
    const manifest = (name: string, entry: string) =>
      JSON.stringify({
        id: "clash",
        name: "충돌",
        version: "1.0.0",
        tools: [{ name, description: "테스트용 도구 설명입니다.", type: "command", command: { runtime: "node", entry } }],
      });
    fs.writeFileSync(path.join(dir, "clash", "plugin.json"), manifest("calculator", "run.mjs"));
    const { plugins, admin } = setupPlugins(dir);
    plugins.scan();
    plugins.setEnabled(admin, "clash", true);
    expect(plugins.list()[0]!.status).toBe("error");
    expect(plugins.list()[0]!.error).toContain("이미 있습니다");

    fs.writeFileSync(path.join(dir, "clash", "plugin.json"), manifest("my_tool", "../outside.mjs"));
    expect(plugins.scan()[0]!.status).toBe("error");
  });
});

// =============================================================================
// ⑥ 품질 평가
// =============================================================================

describe("품질 평가", () => {
  it("저장소의 평가 세트는 모두 형식이 올바르다", () => {
    for (const set of ["tool", "rag", "data"] as const) {
      const cases = loadEvalCases(path.resolve("eval"), set);
      expect(cases.length).toBeGreaterThan(0);
    }
  });

  it("정답 비교는 공백·쉼표·대소문자를 무시한다", () => {
    expect(normalizeAnswer("합계는 28,296,000 원")).toContain("28296000");
  });

  it("채점: Tool 선택·인자·정답·출처·거부", () => {
    const base: EvalCase = { id: "c", question: "q", expectTool: ["query_data"], expectAnswerAny: ["13308000"], expectCitation: true };
    const good = scoreCase(base, {
      tools: [{ name: "query_data", ok: true, invalidArgs: false }],
      answer: "서울 합계는 13,308,000원입니다 [1]",
      citations: 1,
      stopReason: "completed",
      error: null,
    });
    expect(good.passed).toBe(true);
    const bad = scoreCase(base, {
      tools: [{ name: "describe_data", ok: true, invalidArgs: true }],
      answer: "모르겠습니다",
      citations: 0,
      stopReason: "completed",
      error: null,
    });
    expect(bad.passed).toBe(false);
    expect(bad.scores).toMatchObject({ toolSelection: false, argsValid: false, answerAny: false, citation: false });

    const refusal = scoreCase(
      { id: "r", question: "주차 요금?", expectRefusal: true },
      { tools: [], answer: "문서에서 주차 요금 정보를 찾을 수 없습니다.", citations: 0, stopReason: "completed", error: null },
    );
    expect(refusal.passed).toBe(true);
  });

  it("세트별 요약 점수", () => {
    const summary = summarize([
      { set: "tool", caseId: "a", passed: true, scores: { toolSelection: true, answerAny: null }, question: "", answer: "", tools: [], stopReason: "completed", durationMs: 1000, tokens: 10, error: null },
      { set: "tool", caseId: "b", passed: false, scores: { toolSelection: false, answerAny: true }, question: "", answer: "", tools: [], stopReason: "completed", durationMs: 3000, tokens: 10, error: null },
    ]);
    expect(summary[0]).toMatchObject({ set: "tool", total: 2, passed: 1, accuracy: 0.5, avgDurationMs: 2000 });
    expect(summary[0]!.metrics).toEqual({ toolSelection: 0.5, answerAny: 1 });
  });

  it("평가 실행은 개인 사용량·한도에서 빠진다", async () => {
    const { agent, runRepository } = createTestServices({ steps: [() => ({ content: "답" })] });
    const events = await collect(agent.run({ messages: [{ role: "user", content: "질문" }], mode: "general" }, new AbortController().signal, { channel: "eval", priority: "background" }));
    expect(finished(events).stopReason).toBe("completed");
    expect(runRepository.records.at(-1)?.channel).toBe("eval");
  });
});

// =============================================================================
// ⑦ 대기열 유휴 시간 / DB 스키마
// =============================================================================

describe("대기열 유휴 시간과 DB 스키마", () => {
  it("실행 중이면 유휴 시간 0, 끝나면 다시 늘어난다", async () => {
    const queue = new InferenceQueue(1);
    const ticket = await queue.acquire(new AbortController().signal, 1_000);
    expect(queue.idleMs()).toBe(0);
    ticket.release();
    await new Promise((r) => setTimeout(r, 15));
    expect(queue.idleMs()).toBeGreaterThanOrEqual(10);
  });

  it("최신 스키마 버전은 v3 (VLM 보정·평가 테이블)", () => {
    const database = new AppDatabase(":memory:");
    expect(database.schemaVersion).toBe(AppDatabase.latestSchemaVersion);
    expect(AppDatabase.latestSchemaVersion).toBeGreaterThanOrEqual(3);
  });

  it("파일 DB를 업데이트할 때 마이그레이션 전에 백업한다", () => {
    const dir = tempDir();
    const file = path.join(dir, "app.db");
    const first = new AppDatabase(file);
    // 이전 버전에서 온 것처럼 버전을 낮추고 v3에서 추가한 열·표를 지운다.
    first.db.exec("DROP TABLE eval_results; DROP TABLE eval_runs;");
    for (const column of ["vlm_text", "vlm_status", "vlm_similarity", "vlm_checked_at", "skew_deg"]) {
      first.db.exec(`ALTER TABLE pages DROP COLUMN ${column}`);
    }
    first.db.exec("PRAGMA user_version = 2");
    first.db.close();

    const upgraded = new AppDatabase(file);
    expect(upgraded.schemaVersion).toBe(AppDatabase.latestSchemaVersion);
    const backups = fs.readdirSync(path.join(dir, "backups"));
    expect(backups.some((name) => /^app-v2-.*\.db$/.test(name))).toBe(true);
    upgraded.db.close();
  });
});

// =============================================================================
// ⑧ 오프라인 업데이트 패키지
// =============================================================================

/** 사용하지 않는 포트 하나 */
async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

describe("오프라인 업데이트 적용", () => {
  /** 최소 패키지 폴더 만들기 (manifest 포함) */
  function makePackage(version: string, files: Record<string, string>) {
    const dir = tempDir("laa-pkg-");
    fs.cpSync(path.resolve("scripts/apply-update.mjs"), path.join(dir, "scripts", "apply-update.mjs"));
    const all: Record<string, string> = { "package.json": JSON.stringify({ name: "local-ai-agent", version }), ...files };
    for (const [rel, content] of Object.entries(all)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    const manifestFiles: Record<string, { sha256: string; size: number }> = {};
    const walk = (current: string) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          const data = fs.readFileSync(full);
          manifestFiles[path.relative(dir, full).replace(/\\/g, "/")] = { sha256: createHash("sha256").update(data).digest("hex"), size: data.length };
        }
      }
    };
    walk(dir);
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ name: "local-ai-agent", version, includes: {}, files: manifestFiles }));
    return dir;
  }

  const run = (pkgDir: string, args: string[], port: number) =>
    spawnSync(process.execPath, [path.join(pkgDir, "scripts", "apply-update.mjs"), ...args], {
      encoding: "utf8",
      env: { ...process.env, PORT: String(port) },
    });

  it("무결성 검사 → 백업 → 프로그램 교체, 설정·사용자 파일은 보존, 되돌리기 가능", async () => {
    const port = await freePort();
    // 기존 설치 (0.3.0): 사용자가 고친 설정·평가 문항·DB가 있음
    const target = tempDir("laa-target-");
    fs.writeFileSync(path.join(target, "package.json"), JSON.stringify({ name: "local-ai-agent", version: "0.3.0" }));
    fs.mkdirSync(path.join(target, "config"));
    fs.writeFileSync(path.join(target, "config", "agent.config.jsonc"), '{ "mode": "multi" }');
    fs.mkdirSync(path.join(target, "eval"));
    fs.writeFileSync(path.join(target, "eval", "tool-ko.jsonl"), "사용자가 고친 문항");
    fs.mkdirSync(path.join(target, "data"));
    fs.writeFileSync(path.join(target, "data", "app.db"), "old-db");
    fs.mkdirSync(path.join(target, "scripts"));
    fs.writeFileSync(path.join(target, "scripts", "old.mjs"), "old");

    const pkg = makePackage("0.4.0", {
      "scripts/server.mjs": "new server",
      "config.default/agent.config.jsonc": '{ "mode": "single" }',
      "eval/tool-ko.jsonl": "새 문항",
      "eval/data-ko.jsonl": "새 데이터 문항",
      "start.bat": "@echo off",
    });

    expect(run(pkg, ["--verify-only"], port).status).toBe(0);

    const result = run(pkg, ["--target", target], port);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    // 프로그램 교체 (예전 스크립트는 사라짐)
    expect(fs.readFileSync(path.join(target, "scripts", "server.mjs"), "utf8")).toBe("new server");
    expect(fs.existsSync(path.join(target, "scripts", "old.mjs"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8")).version).toBe("0.4.0");
    // 설정·사용자 수정 파일 보존, 없는 파일만 추가
    expect(fs.readFileSync(path.join(target, "config", "agent.config.jsonc"), "utf8")).toContain("multi");
    expect(fs.readFileSync(path.join(target, "eval", "tool-ko.jsonl"), "utf8")).toBe("사용자가 고친 문항");
    expect(fs.existsSync(path.join(target, "eval", "data-ko.jsonl"))).toBe(true);
    // 백업
    const backupRoot = path.join(target, "backups");
    const [backup] = fs.readdirSync(backupRoot);
    expect(backup).toMatch(/^update-0\.3\.0-/);
    expect(fs.readFileSync(path.join(backupRoot, backup!, "db", "app.db"), "utf8")).toBe("old-db");

    // 같은 버전으로 다시 적용하면 거부
    expect(run(pkg, ["--target", target], port).status).not.toBe(0);

    // 되돌리기
    fs.writeFileSync(path.join(target, "data", "app.db"), "migrated-db");
    const rollback = run(pkg, ["--target", target, "--rollback", path.join(backupRoot, backup!)], port);
    expect(rollback.status, rollback.stderr).toBe(0);
    expect(fs.existsSync(path.join(target, "scripts", "old.mjs"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8")).version).toBe("0.3.0");
    expect(fs.readFileSync(path.join(target, "data", "app.db"), "utf8")).toBe("old-db");
  });

  it("반입 중 파일이 바뀌면 무결성 검사에서 멈춘다", async () => {
    const port = await freePort();
    const pkg = makePackage("0.4.0", { "scripts/server.mjs": "원본" });
    fs.writeFileSync(path.join(pkg, "scripts", "server.mjs"), "변조");
    const result = run(pkg, ["--verify-only"], port);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("무결성 검사 실패");
  });

  it("서버가 실행 중이면 업데이트하지 않는다", async () => {
    const server = net.createServer().listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const port = (server.address() as net.AddressInfo).port;
    const pkg = makePackage("0.4.0", {});
    const target = tempDir("laa-target-");
    const result = run(pkg, ["--target", target], port);
    server.close();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("서버가 실행 중");
  });
});
