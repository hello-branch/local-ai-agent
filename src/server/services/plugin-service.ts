/**
 * PluginService – 플러그인 Tool 검색·승인·등록 (설계서 §14 tools/plugins) – [Phase 4]
 * =============================================================================
 * 흐름
 *   1) 스캔: plugins/<id>/plugin.json 을 읽어 형식을 검증하고, 무결성 해시를 계산한다.
 *        해시 = SHA-256(플러그인 폴더의 모든 파일: plugin.json·실행 파일·데이터 파일)
 *   2) 승인: 관리자가 관리 화면에서 [사용]을 누르면 그 시점의 해시를 저장한다(settings 테이블).
 *   3) 사용: 저장한 해시와 지금 해시가 같은 플러그인만 Tool로 등록된다.
 *        파일이 바뀌면(누가 스크립트를 고치면) 자동으로 "변경됨 – 재승인 필요" 상태가 되어 쓰이지 않는다.
 *
 * - 기본 제공 Tool과 이름이 같거나, 다른 플러그인과 Tool 이름이 겹치면 해당 플러그인은 오류로 표시된다.
 * - riskLevel이 safe가 아닌 Tool은 웹에서 매번 승인을 받고, IDE·MCP 경로에서는 보이지 않는다(ToolService 규칙).
 * - 플러그인 실행도 다른 Tool처럼 감사 로그(실행 기록)에 남는다.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AgentMode } from "@/shared/schemas/agent";
import type { AuthUser } from "@/shared/schemas/auth";
import type { PluginInfo } from "@/shared/schemas/admin";
import { AppError, errorMessage } from "../errors";
import { parametersToZod, pluginManifestSchema, type PluginManifest, type PluginToolSpec } from "../plugins/plugin-manifest";
import { resolveEntry, runPluginTool } from "../plugins/plugin-runner";
import type { AuditRepository } from "../repositories/audit-repository";
import type { SettingsRepository } from "../repositories/settings-repository";
import { ALL_TOOLS } from "../tools/registry";
import { ToolError } from "../tools/tool-error";
import { defineTool, type RegisteredTool } from "../tools/types";
import type { ConfigService } from "./config-service";

/** 승인 정보 저장 키 */
const settingKey = (id: string) => `plugin:${id}`;
const approvalSchema = z.object({ enabled: z.boolean(), approvedHash: z.string().nullable(), approvedAt: z.string().nullable() });

/** 해시에 넣을 수 있는 플러그인 폴더 전체 크기 상한 (너무 큰 폴더는 플러그인으로 보지 않음) */
const MAX_PLUGIN_BYTES = 100 * 1024 * 1024;

/** 플러그인 폴더 안 파일 1개의 정보 (해시·지문 계산용) */
interface PluginFileEntry {
  /** 플러그인 폴더 기준 상대 경로 ('/' 구분) */
  rel: string;
  full: string;
  size: number;
  mtimeMs: number;
}

/**
 * 플러그인 폴더의 일반 파일 목록 (경로 순 정렬)
 * 심볼릭 링크·정션(Windows)은 허용하지 않는다.
 *   링크를 건너뛰면 링크 너머의 파일이 바뀌어도 해시가 그대로라 재승인 없이 실행될 수 있고,
 *   따라가면 플러그인 폴더 밖 파일이 해시·실행 대상이 된다. 그래서 아예 오류로 처리한다.
 *   (Node는 Windows 정션도 lstat에서 isSymbolicLink() = true로 알려 준다)
 */
function listPluginFiles(dir: string): PluginFileEntry[] {
  const files: PluginFileEntry[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).replace(/\\/g, "/");
      if (entry.isSymbolicLink()) {
        throw new Error(`플러그인 폴더 안에 심볼릭 링크·정션은 둘 수 없습니다: ${rel} (실제 파일로 바꾸세요)`);
      }
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const stat = fs.lstatSync(full);
        files.push({ rel, full, size: stat.size, mtimeMs: stat.mtimeMs });
      } else {
        throw new Error(`플러그인 폴더에 일반 파일이 아닌 항목이 있습니다: ${rel}`);
      }
    }
  };
  walk(dir);
  // 운영체제마다 readdir 순서가 다를 수 있으므로 정렬한다. (기존 승인 해시와 같도록 이전과 같은 절대 경로 기준)
  return files.sort((a, b) => (a.full < b.full ? -1 : a.full > b.full ? 1 : 0));
}

/**
 * 무결성 해시: 플러그인 폴더의 모든 파일(상대 경로 + 내용)을 경로 순서대로 SHA-256
 * 실행 파일뿐 아니라 설정·데이터 파일(예: holidays.json)이 바뀌어도 재승인이 필요하게 한다.
 * 심볼릭 링크·정션이 있으면 오류를 던진다(listPluginFiles 참고).
 */
export function hashDirectory(dir: string): string {
  const hash = createHash("sha256");
  let total = 0;
  for (const file of listPluginFiles(dir)) {
    const data = fs.readFileSync(file.full);
    total += data.length;
    if (total > MAX_PLUGIN_BYTES) throw new Error("플러그인 폴더가 너무 큽니다(100MB 초과).");
    hash.update(file.rel).update("\0").update(data).update("\0");
  }
  return hash.digest("hex");
}

/**
 * 가벼운 변경 감지용 지문: 파일마다 (상대 경로, 크기, 수정 시각)만 모은 문자열
 * 실행할 때마다 전체 해시를 다시 계산하면 느리므로, 먼저 지문을 비교하고
 * 다를 때만 전체 해시를 다시 계산한다.
 */
export function fingerprintDirectory(dir: string): string {
  return listPluginFiles(dir)
    .map((f) => `${f.rel}\0${f.size}\0${f.mtimeMs}`)
    .join("\n");
}

/** 스캔 결과 (내부용) */
interface ScannedPlugin {
  id: string;
  dir: string;
  manifest: PluginManifest | null;
  hash: string | null;
  /** 스캔(또는 마지막 무결성 확인) 시점의 지문 – 실행 직전 빠른 변경 감지용 */
  fingerprint: string | null;
  error: string | null;
}

/** ToolService가 쓰는 플러그인 Tool 목록 */
export interface PluginToolEntry {
  tool: RegisteredTool;
  modes: readonly AgentMode[];
  pluginId: string;
}

export class PluginService {
  private scanned: ScannedPlugin[] = [];
  private tools: PluginToolEntry[] = [];

  constructor(
    private readonly configService: ConfigService,
    private readonly settings: SettingsRepository,
    private readonly audit: AuditRepository,
  ) {}

  /** 플러그인 폴더 절대 경로 */
  private get rootDir(): string {
    return this.configService.getPaths().pluginsDir;
  }

  /** 폴더를 다시 읽고 Tool 목록을 새로 만든다. (서버 시작 시, 관리 화면 [다시 검색]) */
  scan(): PluginInfo[] {
    const root = this.rootDir;
    const dirs = fs.existsSync(root)
      ? fs
          .readdirSync(root, { withFileTypes: true })
          .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith("."))
      : [];
    this.scanned = dirs.map((d) =>
      // 플러그인 폴더 자체가 링크·정션이면 승인 후 링크 대상을 바꿔치기할 수 있으므로 오류로 표시한다.
      d.isSymbolicLink()
        ? { id: d.name, dir: path.join(root, d.name), manifest: null, hash: null, fingerprint: null, error: "플러그인 폴더가 심볼릭 링크·정션입니다. 실제 폴더로 복사하세요." }
        : this.read(path.join(root, d.name), d.name),
    );
    this.rebuildTools();
    return this.list();
  }

  /** 플러그인 1개 읽기 + 검증 + 해시 */
  private read(dir: string, folderName: string): ScannedPlugin {
    const manifestPath = path.join(dir, "plugin.json");
    try {
      if (!fs.existsSync(manifestPath)) throw new Error("plugin.json이 없습니다.");
      const raw = fs.readFileSync(manifestPath);
      const parsed = pluginManifestSchema.safeParse(JSON.parse(raw.toString("utf8")));
      if (!parsed.success) {
        throw new Error(parsed.error.issues.map((i) => `${i.path.join(".") || "(전체)"}: ${i.message}`).join("; "));
      }
      const manifest = parsed.data;
      if (manifest.id !== folderName) throw new Error(`id(${manifest.id})가 폴더 이름(${folderName})과 다릅니다.`);

      for (const tool of manifest.tools) {
        if (tool.type !== "command") continue;
        const entry = resolveEntry(dir, tool.command.entry);
        if (!fs.existsSync(entry)) throw new Error(`${tool.name}: 실행 파일이 없습니다(${tool.command.entry}).`);
      }
      // 지문을 먼저 잡고 해시를 계산한다. (그 사이에 파일이 바뀌면 실행 시 지문이 달라 해시를 다시 확인하게 됨)
      const fingerprint = fingerprintDirectory(dir);
      return { id: manifest.id, dir, manifest, hash: hashDirectory(dir), fingerprint, error: null };
    } catch (error) {
      return { id: folderName, dir, manifest: null, hash: null, fingerprint: null, error: errorMessage(error) };
    }
  }

  private approvalOf(id: string): z.infer<typeof approvalSchema> {
    const parsed = approvalSchema.safeParse(this.settings.get(settingKey(id)));
    return parsed.success ? parsed.data : { enabled: false, approvedHash: null, approvedAt: null };
  }

  /** 승인된(사용 중 + 해시 일치) 플러그인의 Tool로 목록을 다시 만든다. */
  private rebuildTools(): void {
    const used = new Set(ALL_TOOLS.keys());
    const tools: PluginToolEntry[] = [];
    for (const plugin of this.scanned) {
      if (!plugin.manifest || !plugin.hash) continue;
      const approval = this.approvalOf(plugin.id);
      if (!approval.enabled || approval.approvedHash !== plugin.hash) continue;
      // 이름 충돌 검사 (기본 Tool·다른 플러그인)
      const clash = plugin.manifest.tools.find((t) => used.has(t.name));
      if (clash) {
        plugin.error = `Tool 이름 '${clash.name}'이(가) 이미 있습니다. 이름을 바꾸세요.`;
        continue;
      }
      for (const spec of plugin.manifest.tools) {
        used.add(spec.name);
        tools.push({ tool: this.toTool(plugin, spec), modes: spec.modes, pluginId: plugin.id });
      }
    }
    this.tools = tools;
  }

  /** 매니페스트의 Tool 정의 → RegisteredTool */
  private toTool(plugin: ScannedPlugin, spec: PluginToolSpec): RegisteredTool {
    const manifest = plugin.manifest!;
    const describeCall = (input: unknown) =>
      spec.type === "command"
        ? `플러그인 ${manifest.name} (${manifest.id} ${manifest.version}) → ${spec.command.runtime} ${spec.command.entry}\n입력: ${JSON.stringify(input, null, 2)}`
        : `플러그인 ${manifest.name} (${manifest.id} ${manifest.version}) → ${spec.http.method} ${spec.http.url}\n입력: ${JSON.stringify(input, null, 2)}`;

    return defineTool({
      name: spec.name,
      description: `${spec.description} (플러그인: ${manifest.name})`,
      inputSchema: parametersToZod(spec.parameters),
      riskLevel: spec.riskLevel,
      isAvailable: (config) => config.plugins.enabled,
      timeoutSec: (config) => (spec.type === "command" ? spec.command.timeoutSec : spec.http.timeoutSec) ?? config.plugins.timeoutSec,
      // safe가 아니면 실행 전에 사용자 승인 (IDE·MCP 경로에서는 ToolService가 아예 숨긴다)
      prepare: async (input) =>
        spec.riskLevel === "safe"
          ? { type: "run", state: undefined }
          : {
              type: "approval",
              state: undefined,
              approval: {
                title: `플러그인 실행: ${spec.name}`,
                kind: "text",
                detail: describeCall(input),
                reason: null,
                ruleId: `plugin:${manifest.id}`,
                allowSessionScope: true,
                grantKey: `plugin:${manifest.id}:${spec.name}`,
              },
            },
      execute: async (input, context) => {
        // 승인 후 파일이 바뀌었으면(다음 스캔 전이라도) 실행하지 않는다.
        this.assertIntegrity(plugin, context.user.id);
        const { plugins } = context.config;
        return runPluginTool(spec, input as Record<string, unknown>, {
          pluginDir: plugin.dir,
          signal: context.signal,
          timeoutSec: (spec.type === "command" ? spec.command.timeoutSec : spec.http.timeoutSec) ?? plugins.timeoutSec,
          maxOutputBytes: plugins.maxOutputBytes,
          allowedHosts: plugins.allowedHosts,
          username: context.user.username,
          workspaceRoot: context.workspace.root,
        });
      },
    });
  }

  /**
   * 실행 직전 무결성 확인
   *   1) 지문(경로·크기·수정 시각)이 스캔 때와 같으면 통과 (빠른 경로)
   *   2) 다르면 전체 해시를 다시 계산해 승인된 해시와 비교
   *      - 같으면(예: 내용 그대로 저장만 다시 함) 지문을 갱신하고 통과
   *      - 다르면 "변경됨 – 재승인 필요" 상태로 바꾸고 Tool 목록에서 빼며 실행을 거부한다.
   * 한계: 크기·수정 시각을 그대로 둔 채 내용만 바꾸는 경우는 지문으로 잡지 못한다(다음 스캔에서 감지).
   */
  private assertIntegrity(plugin: ScannedPlugin, userId: string): void {
    const approval = this.approvalOf(plugin.id);
    if (!approval.enabled || !approval.approvedHash) {
      throw new ToolError("POLICY_DENIED", `플러그인 ${plugin.id}은(는) 사용 승인되지 않았습니다.`);
    }
    let reason: string | null = null;
    try {
      const fingerprint = fingerprintDirectory(plugin.dir);
      if (fingerprint === plugin.fingerprint && plugin.hash === approval.approvedHash) return;
      const hash = hashDirectory(plugin.dir);
      if (hash === approval.approvedHash) {
        plugin.fingerprint = fingerprint;
        plugin.hash = hash;
        return;
      }
      plugin.hash = hash;
      plugin.fingerprint = fingerprint;
      reason = "승인 후 플러그인 파일이 바뀌었습니다";
    } catch (error) {
      // 링크가 생겼거나 파일을 읽을 수 없음 → 오류 상태로 표시
      plugin.error = errorMessage(error);
      reason = plugin.error;
    }
    // Tool 목록에서 이 플러그인을 뺀다 (재승인 전까지 모델에게도 보이지 않게)
    this.tools = this.tools.filter((t) => t.pluginId !== plugin.id);
    this.audit.add({
      userId,
      kind: "admin",
      action: "plugin.integrity_failed",
      target: plugin.id,
      ok: false,
      detail: { reason, approvedHash: approval.approvedHash, currentHash: plugin.hash },
    });
    throw new ToolError("POLICY_DENIED", `플러그인 ${plugin.id} 실행 거부: ${reason}. 관리자가 관리 화면에서 다시 승인해야 합니다.`);
  }

  /** 등록된 플러그인 Tool (ToolService용) */
  listTools(): PluginToolEntry[] {
    return this.configService.get().plugins.enabled ? this.tools : [];
  }

  /** 관리 화면 목록 */
  list(): PluginInfo[] {
    return this.scanned.map((plugin) => {
      const approval = this.approvalOf(plugin.id);
      const status: PluginInfo["status"] = plugin.error
        ? "error"
        : !approval.enabled
          ? "disabled"
          : approval.approvedHash !== plugin.hash
            ? "changed"
            : "enabled";
      return {
        id: plugin.id,
        name: plugin.manifest?.name ?? plugin.id,
        version: plugin.manifest?.version ?? "-",
        description: plugin.manifest?.description ?? "",
        author: plugin.manifest?.author ?? null,
        status,
        error: plugin.error,
        hash: plugin.hash,
        approvedAt: approval.approvedAt,
        tools: (plugin.manifest?.tools ?? []).map((t) => ({
          name: t.name,
          description: t.description,
          type: t.type,
          riskLevel: t.riskLevel,
          modes: t.modes,
          target: t.type === "command" ? `${t.command.runtime} ${t.command.entry}` : `${t.http.method} ${t.http.url}`,
        })),
      };
    });
  }

  /** 사용/중지 (사용하면 현재 해시로 승인) */
  setEnabled(user: AuthUser, id: string, enabled: boolean): PluginInfo {
    const plugin = this.scanned.find((p) => p.id === id);
    if (!plugin) throw new AppError("NOT_FOUND", `플러그인이 없습니다: ${id} ([다시 검색]을 눌러 보세요)`);
    if (enabled && (!plugin.manifest || !plugin.hash)) {
      throw new AppError("VALIDATION_ERROR", `형식 오류가 있는 플러그인은 사용할 수 없습니다: ${plugin.error ?? ""}`);
    }
    this.settings.set(
      settingKey(id),
      { enabled, approvedHash: enabled ? plugin.hash : null, approvedAt: enabled ? new Date().toISOString() : null },
      user.id,
    );
    this.audit.add({
      userId: user.id,
      kind: "admin",
      action: enabled ? "plugin.enable" : "plugin.disable",
      target: id,
      ok: true,
      detail: { version: plugin.manifest?.version ?? null, hash: plugin.hash },
    });
    // 이름 충돌 등 오류 표시를 다시 계산하기 위해 다시 읽는다.
    this.scan();
    const info = this.list().find((p) => p.id === id);
    if (!info) throw new AppError("NOT_FOUND", `플러그인이 없습니다: ${id}`);
    return info;
  }
}
