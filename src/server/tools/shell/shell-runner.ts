/**
 * 쉘 명령 실행기 (설계서 §8.4 실행 격리)
 * =============================================================================
 * 실행 방식 (shell.shell 설정)
 *   - direct(권장): 쉘 없이 실행 파일을 직접 실행(spawn, shell:false) → 쉘 해석에 의한 주입 차단
 *       · PATH에서 실행 파일을 찾는다(PATHEXT의 .exe/.cmd/.bat 등).
 *       · npm처럼 .cmd/.bat인 경우 Windows에서는 cmd.exe를 거쳐야 하므로,
 *         인자에 cmd 특수문자(^ & | < > % ! " ( ))가 있으면 거부한 뒤 cmd.exe /d /s /c로 실행한다.
 *   - powershell : powershell.exe -NoProfile -NonInteractive -Command "<명령>"
 *   - cmd        : cmd.exe /d /s /c "<명령>"
 *
 * 공통 보호 장치
 *   - 환경변수를 최소한(PATH, SystemRoot, TEMP 등)으로 줄여 비밀 값이 하위 프로세스에 넘어가지 않게 한다.
 *   - git 실행 강화(git-hardening.ts): 악성 저장소 설정(core.fsmonitor·diff.external·filter 드라이버 등)으로
 *     자동 실행되는 git status/diff/log가 임의 프로그램을 실행하지 못하게 한다.
 *       · 모든 방식: GIT_* 환경변수 강화 + git 명령이면 저장소 설정 사전 검사로 드라이버·별칭 무력화
 *       · direct 방식만: --no-pager, -c 안전 설정, --no-ext-diff --no-textconv, --ignore-submodules=all
 *       · 한계: PowerShell·cmd 방식은 명령 문자열을 쉘이 해석하므로 인자를 덧붙일 수 없다
 *         (환경변수·드라이버 무력화만 적용됨 – 실행되지 않고 오류로 끝남). direct 방식을 권장한다.
 *   - 작업 디렉터리를 작업 폴더 안으로 고정한다.
 *   - 시간 초과·중지 시 하위 프로세스까지 종료한다(Windows: taskkill /T /F).
 *   - 출력은 최대 4MB까지만 모으고, UTF-8이 아니면 CP949로 해석한다(Windows 콘솔 도구 대응).
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { decodeText } from "../builtin/text-file";
import { ToolError } from "../tool-error";
import {
  type GitConfigPair,
  hardenGitEnv,
  hardenGitInvocation,
  isGitProgram,
  readRepoConfigKeys,
  repoConfigOverrides,
} from "./git-hardening";

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const isWindows = process.platform === "win32";

/** 하위 프로세스에 넘길 최소 환경변수 */
export function minimalEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "ComSpec", "TEMP", "TMP", "HOME", "USERPROFILE", "LANG"];
  // NODE_ENV는 Next.js 타입 정의상 필수 항목이라 그대로 전달한다(비밀 값 아님).
  const env: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV };
  // cmd.exe가 PATH보다 현재 폴더(작업 폴더)를 먼저 찾지 않게 한다. 없으면 "git status"만으로도
  // 작업 폴더에 놓인 git.bat·git.exe가 실행될 수 있다.
  if (isWindows) env.NoDefaultCurrentDirectoryInExePath = "1";
  for (const key of keep) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** PATH에서 실행 파일 찾기 (Windows는 PATHEXT 확장자 시도) */
export function resolveExecutable(program: string): string | null {
  const hasDir = program.includes("/") || program.includes("\\");
  const extensions = isWindows
    ? ["", ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.toLowerCase())]
    : [""];
  // 상대 경로 PATH 항목("", ".")은 앱 실행 위치 기준으로 풀리므로 쓰지 않는다.
  const dirs = hasDir
    ? [""]
    : (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter((dir) => dir && path.isAbsolute(dir));
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, program + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // 다음 후보
      }
    }
  }
  return null;
}

/** 프로세스 트리 강제 종료 */
export function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (isWindows) {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => undefined);
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // 이미 종료됨
    }
  }
}

export interface ShellRunResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  truncated: boolean;
}

/** cmd.exe 특수문자 (direct 모드에서 .cmd 실행 시 인자에 있으면 거부) */
const CMD_METACHARS = /[\^&|<>%!"()]/;

export async function runShellCommand(params: {
  argv: string[];
  commandText: string;
  cwd: string;
  mode: "direct" | "powershell" | "cmd";
  timeoutSec: number;
  signal: AbortSignal;
}): Promise<ShellRunResult> {
  const { argv, commandText, cwd, mode, timeoutSec, signal } = params;

  // 환경변수: 최소한으로 줄인 뒤 git 안전 설정을 항상 넣는다.
  // git이 아닌 명령(npm test 등)이 안에서 git을 부르는 경우까지 저장소 설정에 의한 프로그램 실행을 막기 위함이다.
  let env = hardenGitEnv(minimalEnv());
  // git 명령이면 저장소 설정을 미리 읽어 이름이 정해지지 않은 드라이버(filter.X·diff.X 등)·별칭까지 덮어쓴다.
  // (PowerShell·cmd 방식도 첫 단어가 git이면 검사한다. 명령줄 인자 강화는 direct 방식에서만 가능)
  const isGit = isGitProgram(argv[0]);
  let repoOverrides: GitConfigPair[] = [];
  if (isGit) {
    const gitPath = resolveExecutable(mode === "direct" ? argv[0]! : "git");
    if (gitPath) {
      repoOverrides = repoConfigOverrides(await readRepoConfigKeys(gitPath, cwd, minimalEnv()));
      env = hardenGitEnv(minimalEnv(), repoOverrides);
    }
  }

  // 실행할 파일·인자 결정
  let file: string;
  let args: string[];
  let verbatim = false;
  if (mode === "powershell") {
    file = "powershell.exe";
    args = ["-NoProfile", "-NonInteractive", "-Command", commandText];
  } else if (mode === "cmd") {
    file = process.env.ComSpec ?? "cmd.exe";
    args = ["/d", "/s", "/c", `"${commandText}"`];
    verbatim = true;
  } else {
    // 정책 엔진이 먼저 거부하지만, 경로가 붙은 실행 파일은 여기서도 실행하지 않는다(PATH 검색만).
    if (/[\\/:]/.test(argv[0]!)) throw new ToolError("POLICY_DENIED", `실행 파일에는 경로를 붙일 수 없습니다: ${argv[0]}`);
    const resolved = resolveExecutable(argv[0]!);
    if (!resolved) throw new ToolError("NOT_FOUND", `실행 파일을 찾을 수 없습니다: ${argv[0]}`);
    let programArgs = argv.slice(1);
    if (isGit) {
      // direct 방식: --no-pager·-c 안전 설정·--no-ext-diff 등 명령줄 강화까지 적용
      const hardened = hardenGitInvocation(programArgs, minimalEnv(), { extraConfig: repoOverrides });
      programArgs = hardened.args;
      env = hardened.env;
    }
    if (isWindows && /\.(cmd|bat)$/i.test(resolved)) {
      if (programArgs.some((a) => CMD_METACHARS.test(a))) {
        throw new ToolError("POLICY_DENIED", "배치 파일(.cmd/.bat) 인자에 특수문자(^ & | < > % ! \" ( ))를 쓸 수 없습니다.");
      }
      file = process.env.ComSpec ?? "cmd.exe";
      const quoted = [resolved, ...programArgs].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
      args = ["/d", "/s", "/c", `"${quoted}"`];
      verbatim = true;
    } else {
      file = resolved;
      args = programArgs;
    }
  }

  return new Promise<ShellRunResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let captured = 0;
    let truncated = false;
    let timedOut = false;

    const child = spawn(file, args, {
      cwd,
      env,
      windowsHide: true,
      windowsVerbatimArguments: verbatim,
      shell: false,
      // POSIX에서는 프로세스 그룹을 만들어 하위 프로세스까지 함께 종료할 수 있게 한다.
      detached: !isWindows,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const collect = (data: Buffer) => {
      if (captured >= MAX_CAPTURE_BYTES) {
        truncated = true;
        return;
      }
      chunks.push(data);
      captured += data.length;
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutSec * 1_000);
    const onAbort = () => killTree(child.pid);
    signal.addEventListener("abort", onAbort, { once: true });

    child.on("error", (error) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new ToolError("EXECUTION_ERROR", `명령 실행 실패: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      const output = decodeText(Buffer.concat(chunks)).text;
      resolve({ exitCode: code, output, timedOut, truncated });
    });
  });
}
