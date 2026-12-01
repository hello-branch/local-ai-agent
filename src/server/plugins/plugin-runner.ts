/**
 * 플러그인 Tool 실행기 (command / http) – [Phase 4]
 * =============================================================================
 * 보안 원칙
 *   - command: 플러그인 폴더 안의 파일만, 쉘 없이(spawn shell:false) 실행한다. → 명령 주입 불가
 *              환경변수는 최소한만 넘긴다(비밀 값 유출 방지). 작업 폴더(cwd)는 플러그인 폴더.
 *              입력은 표준입력 JSON, 출력은 표준출력. 시간 초과·중지 시 프로세스 트리를 종료한다.
 *   - http   : 설정 plugins.allowedHosts에 있는 호스트만 호출한다(폐쇄망 밖 유출 방지).
 *              리다이렉트는 따라가지 않는다(허용 목록 우회 방지).
 *   - 출력은 plugins.maxOutputBytes에서 자른다.
 *   - 환경변수: LAA_USER(사용자), LAA_WORKSPACE(선택한 작업 폴더), LAA_NODE_MODULES(앱 라이브러리 위치)
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { decodeText } from "../tools/builtin/text-file";
import { killTree, minimalEnv } from "../tools/shell/shell-runner";
import { ToolError } from "../tools/tool-error";
import { renderArgs, type PluginToolSpec } from "./plugin-manifest";

/** 실행 환경 */
export interface PluginRunContext {
  /** 플러그인 폴더 절대 경로 */
  pluginDir: string;
  signal: AbortSignal;
  timeoutSec: number;
  maxOutputBytes: number;
  allowedHosts: string[];
  /** 플러그인에 알려 줄 정보 (환경변수 LAA_USER, LAA_WORKSPACE) */
  username: string;
  workspaceRoot: string;
}

/**
 * 앱의 node_modules 위치
 *   - 개발(npm run dev): 프로젝트 루트/node_modules
 *   - 운영(standalone): server.js가 작업 디렉터리를 .next/standalone으로 바꾸므로 그 안의 node_modules
 *     (next.config.ts의 serverExternalPackages에 있는 패키지만 들어 있다)
 */
export function appNodeModulesDir(): string {
  return path.join(process.cwd(), "node_modules");
}

/** command 형식 플러그인의 실행 파일 절대 경로 (폴더 밖이면 오류) */
export function resolveEntry(pluginDir: string, entry: string): string {
  const resolved = path.resolve(pluginDir, entry);
  const relative = path.relative(pluginDir, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ToolError("POLICY_DENIED", `플러그인 실행 파일은 플러그인 폴더 안에 있어야 합니다: ${entry}`);
  }
  return resolved;
}

/** command 실행 */
async function runCommand(spec: Extract<PluginToolSpec, { type: "command" }>, input: Record<string, unknown>, ctx: PluginRunContext): Promise<string> {
  const entry = resolveEntry(ctx.pluginDir, spec.command.entry);
  const extra = renderArgs(spec.command.args, input);
  let file: string;
  let args: string[];
  if (spec.command.runtime === "node") {
    if (!/\.(m|c)?js$/i.test(entry)) throw new ToolError("POLICY_DENIED", "node 플러그인의 entry는 .js/.mjs/.cjs 파일이어야 합니다.");
    file = process.execPath;
    args = [entry, ...extra];
  } else {
    // .bat/.cmd는 cmd.exe(쉘)를 거쳐야 해서 인자 해석 위험이 있으므로 허용하지 않는다.
    if (process.platform === "win32" && !/\.exe$/i.test(entry)) {
      throw new ToolError("POLICY_DENIED", "exe 플러그인의 entry는 .exe 파일이어야 합니다(.bat/.cmd 불가).");
    }
    file = entry;
    args = extra;
  }

  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    let captured = 0;
    let truncated = false;
    let timedOut = false;

    const child = spawn(file, args, {
      cwd: ctx.pluginDir,
      env: {
        ...minimalEnv(),
        LAA_USER: ctx.username,
        LAA_WORKSPACE: ctx.workspaceRoot,
        // 앱이 가진 라이브러리(exceljs, @napi-rs/canvas 등)를 플러그인이 빌려 쓸 수 있도록 위치를 알려 준다.
        LAA_NODE_MODULES: appNodeModulesDir(),
      },
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdout.on("data", (data: Buffer) => {
      if (captured >= ctx.maxOutputBytes) {
        truncated = true;
        return;
      }
      chunks.push(data);
      captured += data.length;
    });
    child.stderr.on("data", (data: Buffer) => {
      if (errors.reduce((n, b) => n + b.length, 0) < 8_192) errors.push(data);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, ctx.timeoutSec * 1_000);
    const onAbort = () => killTree(child.pid);
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
    };

    child.on("error", (error) => {
      cleanup();
      reject(new ToolError("EXECUTION_ERROR", `플러그인 실행 실패: ${error.message}`));
    });
    child.on("close", (code) => {
      cleanup();
      if (timedOut) return reject(new ToolError("TIMEOUT", `플러그인이 ${ctx.timeoutSec}초 안에 끝나지 않았습니다.`));
      if (ctx.signal.aborted) return reject(new ToolError("EXECUTION_ERROR", "실행이 중단되었습니다."));
      const output = decodeText(Buffer.concat(chunks)).text.trim();
      if (code !== 0) {
        const stderr = decodeText(Buffer.concat(errors)).text.trim();
        return reject(new ToolError("EXECUTION_ERROR", `플러그인이 오류로 끝났습니다(종료 코드 ${code}): ${stderr || output || "(출력 없음)"}`));
      }
      resolve(truncated ? `${output}\n…(출력이 길어 ${ctx.maxOutputBytes}바이트에서 잘랐습니다)` : output || "(출력 없음)");
    });

    // 입력 인자를 JSON 한 줄로 전달하고 입력을 닫는다.
    child.stdin.on("error", () => {
      // 플러그인이 입력을 읽지 않고 끝나면 EPIPE가 날 수 있다 – 무시
    });
    child.stdin.end(`${JSON.stringify(input)}\n`);
  });
}

/** 허용 호스트 확인 ("host" 또는 "host:port" 형식, 대소문자 무시) */
export function isHostAllowed(url: string, allowedHosts: string[]): boolean {
  const parsed = new URL(url);
  const host = parsed.host.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  return allowedHosts.some((allowed) => {
    const a = allowed.trim().toLowerCase();
    return a === host || a === hostname;
  });
}

/** http 호출 */
async function runHttp(spec: Extract<PluginToolSpec, { type: "http" }>, input: Record<string, unknown>, ctx: PluginRunContext): Promise<string> {
  if (!isHostAllowed(spec.http.url, ctx.allowedHosts)) {
    throw new ToolError(
      "POLICY_DENIED",
      `허용되지 않은 호스트입니다: ${new URL(spec.http.url).host} (설정 plugins.allowedHosts에 추가해야 합니다)`,
    );
  }
  const url = new URL(spec.http.url);
  const init: RequestInit = {
    method: spec.http.method,
    redirect: "manual",
    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.timeoutSec * 1_000)]),
    headers: { "X-LAA-User": encodeURIComponent(ctx.username), Accept: "application/json, text/plain;q=0.9, */*;q=0.5" },
  };
  if (spec.http.method === "GET") {
    for (const [key, value] of Object.entries(input)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }
  } else {
    init.body = JSON.stringify(input);
    init.headers = { ...init.headers, "Content-Type": "application/json" };
  }

  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    if (ctx.signal.aborted) throw new ToolError("EXECUTION_ERROR", "실행이 중단되었습니다.");
    throw new ToolError("EXECUTION_ERROR", `사내 시스템 호출 실패(${url.host}): ${error instanceof Error ? error.message : String(error)}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const text = decodeText(buffer.subarray(0, ctx.maxOutputBytes)).text.trim();
  if (response.status >= 300) {
    throw new ToolError("EXECUTION_ERROR", `사내 시스템 응답 오류(HTTP ${response.status}): ${text.slice(0, 500)}`);
  }
  return buffer.length > ctx.maxOutputBytes ? `${text}\n…(응답이 길어 잘랐습니다)` : text || "(응답 없음)";
}

/** 플러그인 Tool 실행 */
export function runPluginTool(spec: PluginToolSpec, input: Record<string, unknown>, ctx: PluginRunContext): Promise<string> {
  return spec.type === "command" ? runCommand(spec, input, ctx) : runHttp(spec, input, ctx);
}
