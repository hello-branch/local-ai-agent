/**
 * EvalService – 한국어 품질 평가 자동화 (설계서 §12) – [Phase 4]
 * =============================================================================
 * 관리 화면에서 [평가 시작]을 누르면, 지금 실행 중인 모델로 평가 세트의 문항을 하나씩 실제 Agent로 실행하고 채점한다.
 *
 *   준비
 *     - rag·문서 문항: eval/fixtures/docs의 문서를 "[평가] xxxxxxxx" 임시 컬렉션에 올려 색인할 때까지 기다린다.
 *     - data 문항   : eval/fixtures/data의 파일을 시작한 관리자의 작업 폴더 _eval/ 로 복사한다.
 *   실행 (문항마다)
 *     - 채널 "eval"(승인 필요 Tool 제외), 대기열 우선순위 background → 사용자 채팅이 항상 먼저 처리된다.
 *     - 문항당 eval.caseTimeoutSec, 반복 eval.maxIterations 상한
 *     - 이벤트에서 Tool 호출 순서·성공 여부·인자 오류, 최종 답변, 인용 수를 모아 채점(eval-cases.ts)
 *   정리
 *     - 임시 컬렉션 삭제, 복사한 파일 삭제
 *     - 세트별 통과율·세부 지표를 저장하고, 모델의 benchmark.eval에도 기록(모델 관리 화면에서 비교)
 *
 * 한 번에 하나의 평가만 실행할 수 있고, [중지]로 언제든 멈출 수 있다.
 * T1(GTX 1650)에서 문항당 수십 초 걸릴 수 있으므로 사용자가 적은 시간에 돌리는 것을 권장한다.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runRequestSchema } from "@/shared/schemas/agent";
import type { AuthUser } from "@/shared/schemas/auth";
import type {
  EvalCaseResult,
  EvalRunInfo,
  EvalSetName,
  EvalSetSummary,
  StartEvalInput,
} from "@/shared/schemas/admin";
import { AppError, errorMessage } from "../errors";
import { EVAL_SET_FILES, loadEvalCases, scoreCase, type EvalCase, type EvalOutcome } from "../eval/eval-cases";
import type { AuditRepository } from "../repositories/audit-repository";
import type { EvalRepository } from "../repositories/eval-repository";
import { workspaceFor } from "../workspace";
import type { AgentService } from "./agent-service";
import type { ConfigService } from "./config-service";
import type { DocumentService } from "./document-service";
import type { ModelService } from "./model-service";

/** 작업 폴더 안의 평가 데이터 폴더 이름 (문항의 경로와 같아야 함) */
export const EVAL_DATA_FOLDER = "_eval";
/** 픽스처 문서 색인 대기 상한 */
const INDEX_TIMEOUT_MS = 10 * 60 * 1_000;

/** 세트별 문항 수 (관리 화면 표시) */
export interface EvalSetAvailability {
  set: EvalSetName;
  count: number;
  error: string | null;
}

/** 평가 중인 모델을 알려 주는 런타임 기능 */
export interface EvalRuntime {
  getActiveModel(): { id: string } | null;
}

/** 실행 결과로 세트별 점수 계산 */
export function summarize(results: EvalCaseResult[]): EvalSetSummary[] {
  const sets = [...new Set(results.map((r) => r.set))];
  return sets.map((set) => {
    const items = results.filter((r) => r.set === set);
    const metrics: Record<string, number> = {};
    const keys = new Set(items.flatMap((r) => Object.keys(r.scores)));
    for (const key of keys) {
      const judged = items.map((r) => r.scores[key]).filter((v): v is boolean => v === true || v === false);
      if (judged.length > 0) metrics[key] = Math.round((judged.filter(Boolean).length / judged.length) * 1000) / 1000;
    }
    const passed = items.filter((r) => r.passed).length;
    return {
      set,
      total: items.length,
      passed,
      accuracy: items.length > 0 ? Math.round((passed / items.length) * 1000) / 1000 : 0,
      metrics,
      avgDurationMs: items.length > 0 ? Math.round(items.reduce((sum, r) => sum + r.durationMs, 0) / items.length) : 0,
    };
  });
}

export class EvalService {
  private current: { runId: string; controller: AbortController } | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly agentService: AgentService,
    private readonly documentService: DocumentService,
    private readonly repository: EvalRepository,
    private readonly modelService: ModelService,
    private readonly runtime: EvalRuntime,
    private readonly audit: AuditRepository,
  ) {}

  private get evalDir(): string {
    return this.configService.getPaths().evalDir;
  }

  /** 세트별 문항 수와 형식 오류 */
  availableSets(): EvalSetAvailability[] {
    return (Object.keys(EVAL_SET_FILES) as EvalSetName[]).map((set) => {
      try {
        return { set, count: loadEvalCases(this.evalDir, set).length, error: null };
      } catch (error) {
        return { set, count: 0, error: errorMessage(error) };
      }
    });
  }

  /** 진행 중인 평가 ID (없으면 null) */
  get runningId(): string | null {
    return this.current?.runId ?? null;
  }

  listRuns(limit = 20): EvalRunInfo[] {
    return this.repository.listRuns(limit);
  }

  getRun(id: string): { run: EvalRunInfo; results: EvalCaseResult[] } {
    const run = this.repository.getRun(id);
    if (!run) throw new AppError("NOT_FOUND", `평가 실행이 없습니다: ${id}`);
    return { run, results: this.repository.getResults(id) };
  }

  /** 평가 시작 (바로 돌려주고 백그라운드에서 진행) */
  start(user: AuthUser, input: StartEvalInput): EvalRunInfo {
    if (this.current) throw new AppError("CONFLICT", "이미 진행 중인 평가가 있습니다. 끝나거나 중지한 뒤 다시 시작하세요.");
    const cases: { set: EvalSetName; testCase: EvalCase }[] = [];
    for (const set of input.sets) {
      const loaded = loadEvalCases(this.evalDir, set);
      const limited = input.limitPerSet ? loaded.slice(0, input.limitPerSet) : loaded;
      cases.push(...limited.map((testCase) => ({ set, testCase })));
    }
    if (cases.length === 0) throw new AppError("VALIDATION_ERROR", `평가 문항이 없습니다. ${this.evalDir} 폴더를 확인하세요.`);

    const runId = randomUUID();
    const modelId = this.runtime.getActiveModel()?.id ?? null;
    this.repository.createRun({ id: runId, startedBy: user.id, modelId, sets: input.sets, total: cases.length });
    this.audit.add({ userId: user.id, kind: "admin", action: "eval.start", target: runId, ok: true, detail: { sets: input.sets, total: cases.length, modelId } });

    const controller = new AbortController();
    this.current = { runId, controller };
    void this.execute(runId, user, cases, controller.signal)
      .catch((error: unknown) => {
        console.error("[eval] 평가 실패:", error);
        this.repository.finishRun(runId, "error", summarize(this.repository.getResults(runId)), errorMessage(error));
      })
      .finally(() => {
        this.current = null;
      });
    return this.repository.getRun(runId)!;
  }

  /** 진행 중인 평가 중지 */
  cancel(user: AuthUser): void {
    if (!this.current) throw new AppError("NOT_FOUND", "진행 중인 평가가 없습니다.");
    this.audit.add({ userId: user.id, kind: "admin", action: "eval.cancel", target: this.current.runId, ok: true });
    this.current.controller.abort();
  }

  /** 평가 본체 */
  private async execute(
    runId: string,
    user: AuthUser,
    cases: { set: EvalSetName; testCase: EvalCase }[],
    signal: AbortSignal,
  ): Promise<void> {
    const needsDocs = cases.some(({ set, testCase }) => (testCase.mode ?? EVAL_SET_FILES[set].mode) === "docs");
    let collectionId: string | null = null;
    let copied: string[] = [];

    try {
      // ---- 준비 ----
      if (needsDocs) collectionId = await this.prepareDocuments(runId, user, signal);
      copied = this.prepareDataFiles(user);

      // ---- 문항 실행 ----
      for (const { set, testCase } of cases) {
        if (signal.aborted) break;
        const result = await this.runCase(set, testCase, user, collectionId, signal);
        if (signal.aborted) break;
        this.repository.addResult(runId, result);
      }

      // ---- 결과 ----
      const results = this.repository.getResults(runId);
      const summary = summarize(results);
      this.repository.finishRun(runId, signal.aborted ? "cancelled" : "completed", summary, signal.aborted ? "관리자가 중지했습니다." : null);
      if (!signal.aborted) this.recordOnModel(runId, summary);
      this.audit.add({ userId: user.id, kind: "admin", action: "eval.finish", target: runId, ok: !signal.aborted, detail: summary });
    } finally {
      // ---- 정리 (실패해도 다른 정리는 계속) ----
      if (collectionId) {
        await this.documentService.deleteCollection(user, collectionId).catch((error: unknown) => console.error("[eval] 임시 컬렉션 삭제 실패:", error));
      }
      this.cleanupDataFiles(user, copied);
    }
  }

  /** 평가용 문서 컬렉션 만들기 → 업로드 → 색인 완료 대기 */
  private async prepareDocuments(runId: string, user: AuthUser, signal: AbortSignal): Promise<string> {
    const dir = path.join(this.evalDir, "fixtures", "docs");
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile()) : [];
    if (files.length === 0) throw new AppError("NOT_FOUND", `평가용 문서가 없습니다: ${dir}`);

    const collection = this.documentService.createCollection(user, {
      name: `[평가] ${runId.slice(0, 8)}`,
      description: "품질 평가용 임시 컬렉션 (평가가 끝나면 자동 삭제)",
      shared: false,
    });
    for (const file of files) {
      await this.documentService.upload(user, collection.id, file, fs.readFileSync(path.join(dir, file)));
    }

    const started = Date.now();
    while (true) {
      if (signal.aborted) return collection.id;
      const docs = this.documentService.listDocuments(user, collection.id);
      const failed = docs.filter((d) => d.status === "error");
      if (failed.length > 0) {
        throw new AppError("UPSTREAM_ERROR", `평가 문서 색인 실패: ${failed.map((d) => `${d.fileName}(${d.errorMessage ?? ""})`).join(", ")}`);
      }
      if (docs.every((d) => d.status === "ready")) return collection.id;
      if (Date.now() - started > INDEX_TIMEOUT_MS) throw new AppError("QUEUE_TIMEOUT", "평가 문서 색인이 10분 안에 끝나지 않았습니다.");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /** 평가용 데이터 파일을 작업 폴더 _eval/ 로 복사. 복사한 파일 경로 목록을 돌려준다(정리용). */
  private prepareDataFiles(user: AuthUser): string[] {
    const source = path.join(this.evalDir, "fixtures", "data");
    if (!fs.existsSync(source)) return [];
    const config = this.configService.get();
    const target = path.join(workspaceFor(config, this.configService.getPaths().workspaceDir, user).root, EVAL_DATA_FOLDER);
    fs.mkdirSync(target, { recursive: true });
    const copied: string[] = [];
    for (const file of fs.readdirSync(source)) {
      const from = path.join(source, file);
      if (!fs.statSync(from).isFile()) continue;
      const to = path.join(target, file);
      // 사용자가 같은 이름의 파일을 만들어 두었으면 덮어쓰지 않는다(평가 문항이 틀릴 수 있음을 감수).
      if (fs.existsSync(to)) continue;
      fs.copyFileSync(from, to);
      copied.push(to);
    }
    return copied;
  }

  /** 복사한 파일만 지우고, 폴더가 비면 폴더도 지운다. */
  private cleanupDataFiles(user: AuthUser, copied: string[]): void {
    for (const file of copied) fs.rmSync(file, { force: true });
    try {
      const config = this.configService.get();
      const dir = path.join(workspaceFor(config, this.configService.getPaths().workspaceDir, user).root, EVAL_DATA_FOLDER);
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    } catch (error) {
      console.warn("[eval] 평가 폴더 정리 실패:", errorMessage(error));
    }
  }

  /** 문항 1개 실행 + 채점 */
  private async runCase(
    set: EvalSetName,
    testCase: EvalCase,
    user: AuthUser,
    collectionId: string | null,
    signal: AbortSignal,
  ): Promise<EvalCaseResult> {
    const config = this.configService.get();
    const mode = testCase.mode ?? EVAL_SET_FILES[set].mode;
    const started = Date.now();
    const timeout = AbortSignal.timeout(config.eval.caseTimeoutSec * 1_000);
    const caseSignal = AbortSignal.any([signal, timeout]);

    const outcome: EvalOutcome = { tools: [], answer: "", citations: 0, stopReason: null, error: null };
    const byCallId = new Map<string, EvalOutcome["tools"][number]>();
    let tokens = 0;
    try {
      const request = runRequestSchema.parse({
        messages: [{ role: "user", content: testCase.question }],
        mode,
        limits: { maxIterations: config.eval.maxIterations },
        ...(mode === "docs" && collectionId ? { collectionIds: [collectionId] } : {}),
      });
      for await (const event of this.agentService.run(request, caseSignal, { user, channel: "eval", priority: "background" })) {
        if (event.type === "tool_call") {
          const entry = { name: event.name, ok: false, invalidArgs: false };
          byCallId.set(event.callId, entry);
          outcome.tools.push(entry);
        } else if (event.type === "tool_result") {
          const entry = byCallId.get(event.callId);
          if (entry) {
            entry.ok = event.ok;
            entry.invalidArgs = /^오류\((INVALID_ARGUMENTS|INVALID_JSON)\)/.test(event.output);
          }
        } else if (event.type === "run_finished") {
          outcome.answer = event.finalAnswer;
          outcome.stopReason = event.stopReason;
          outcome.citations = event.citations.length;
          outcome.error = event.errorMessage ?? null;
          tokens = event.stats.totalTokens;
        }
      }
    } catch (error) {
      outcome.error = errorMessage(error);
    }
    if (timeout.aborted && !signal.aborted) outcome.error = `문항 제한 시간(${config.eval.caseTimeoutSec}초) 초과`;

    const { scores, passed } = scoreCase(testCase, outcome);
    return {
      set,
      caseId: testCase.id,
      passed,
      scores,
      question: testCase.question,
      answer: outcome.answer.slice(0, 4_000),
      tools: outcome.tools.map((t) => ({ name: t.name, ok: t.ok })),
      stopReason: outcome.stopReason,
      durationMs: Date.now() - started,
      tokens,
      error: outcome.error,
    };
  }

  /** 모델 관리 화면에서 비교할 수 있도록 모델의 benchmark.eval에 통과율 기록 */
  private recordOnModel(runId: string, summary: EvalSetSummary[]): void {
    const run = this.repository.getRun(runId);
    if (!run?.modelId) return;
    try {
      const model = this.modelService.get(run.modelId);
      const accuracy = (set: EvalSetName) => summary.find((s) => s.set === set)?.accuracy ?? model.benchmark?.eval?.[set] ?? null;
      const previous = model.benchmark ?? { testedAt: new Date().toISOString(), tokensPerSec: null, toolAccuracy: 0, cases: [] };
      this.modelService.store.setBenchmark(run.modelId, {
        ...previous,
        eval: { runId, evaluatedAt: new Date().toISOString(), tool: accuracy("tool"), rag: accuracy("rag"), data: accuracy("data") },
      });
    } catch (error) {
      console.warn("[eval] 모델에 평가 결과 기록 실패:", errorMessage(error));
    }
  }
}
