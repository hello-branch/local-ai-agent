/**
 * LlamaProcess – llama-server 자식 프로세스 1개 관리
 * =============================================================================
 * 채팅용(RuntimeService)과 임베딩용(EmbeddingService) llama-server가 같은 방식으로 관리되므로
 * 프로세스 실행·준비 대기·로그·종료를 이 클래스로 묶었다.
 *
 *   start() : 실행 → /health가 200이 될 때까지 대기 → 성공/실패(메모리 부족 여부 포함) 반환
 *   stop()  : 종료 (5초 안에 끝나지 않으면 강제 종료)
 *   준비 완료 뒤 프로세스가 스스로 죽으면 onUnexpectedExit 콜백으로 알린다.
 *
 * 로그: 최근 200줄은 메모리에(화면 표시), 전체는 data/logs/<이름>-YYYY-MM-DD.log 날짜별 파일에 남긴다.
 *       보존 기간(logs.retentionDays, 기본 5일)이 지난 파일은 log-retention.ts가 자동으로 지운다.
 */
import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import path from "node:path";
import type { Readable } from "node:stream";
import { DailyLogWriter } from "../logs/log-retention";

const MAX_LOG_LINES = 200;
/** GPU 메모리 부족을 나타내는 llama.cpp 로그 문구 (레이어를 줄여 재시도할지 판단) */
const OOM_PATTERNS = [/out of memory/i, /cudaMalloc failed/i, /failed to allocate/i, /unable to allocate/i];

export type LaunchResult = { ok: true } | { ok: false; oom: boolean; message: string };

/** Windows 애플리케이션 제어(스마트 앱 컨트롤·WDAC) 차단으로 실행하지 못했을 때 덧붙이는 안내 */
export const APP_CONTROL_HINT =
  "Windows 스마트 앱 컨트롤·WDAC가 llama-server.exe를 차단했을 수 있습니다. 이벤트 뷰어 CodeIntegrity 이벤트 3077을 확인하세요";

/** 실행 오류(spawn error)가 애플리케이션 제어 차단으로 보이는지 */
export function looksAppControlSpawnError(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  // 차단된 실행 파일은 CreateProcess 실패로 "spawn UNKNOWN"(errno -4094)·EPERM·EACCES가 된다.
  if (code === "UNKNOWN" || code === "EPERM" || code === "EACCES") return true;
  return /Application Control|0x800711C7|blocked/i.test(error.message);
}

/**
 * 시작 직후 종료 코드가 차단·이미지 무결성 오류인지 (Windows)
 *   0xC0000428 (3221226536) STATUS_INVALID_IMAGE_HASH – 서명·해시 검증 실패
 *   0xC0E90002 (3236495362) STATUS_SYSTEM_INTEGRITY_POLICY_VIOLATION – 스마트 앱 컨트롤·WDAC 정책 위반
 *   0x800711C7 (2147946951) – "An Application Control policy has blocked this file"
 */
const APP_CONTROL_EXIT_CODES = new Set([0xc0000428, 0x800711c7, 0xc0e90002, -1073740760, -2147020345, -1058471934]);
export function looksAppControlExitCode(code: number | null): boolean {
  return code !== null && APP_CONTROL_EXIT_CODES.has(code);
}

/** 실행 자체가 실패했을 때의 결과 (차단으로 보이면 안내를 덧붙인다) */
function spawnFailure(error: Error): LaunchResult {
  const hint = looksAppControlSpawnError(error) ? ` (${APP_CONTROL_HINT})` : "";
  return { ok: false, oom: false, message: `llama-server 실행 실패: ${error.message}${hint}` };
}

/** 모든 LlamaProcess 인스턴스 (Node 종료 시 한꺼번에 정리) */
const instances = new Set<LlamaProcess>();
let exitHookRegistered = false;

/**
 * Node 프로세스가 끝날 때 llama-server가 남지 않도록 종료 훅을 한 번만 등록한다.
 * Next.js 서버는 Ctrl+C·SIGTERM을 받으면 process.exit()를 호출하므로 "exit" 이벤트만으로 충분하다.
 * Windows에서는 부모가 끝나도 자식 프로세스가 자동 종료되지 않아 이 훅이 꼭 필요하다.
 */
function registerExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const instance of instances) instance.killNow();
  });
}

export class LlamaProcess {
  private child: ChildProcess | null = null;
  private readonly logs: string[] = [];
  /** 준비 완료 이후 비정상 종료 시 호출 */
  onUnexpectedExit: ((message: string) => void) | null = null;
  private ready = false;

  /**
   * @param name        로그 파일 이름 (예: "llama-server" → data/logs/llama-server-2026-11-30.log)
   * @param getLogsDir  로그 폴더 (설정 변경을 반영하도록 함수로 받음)
   */
  constructor(
    private readonly name: string,
    private readonly getLogsDir: () => string,
  ) {
    instances.add(this);
  }

  /** 프로세스가 살아 있는지 */
  get running(): boolean {
    return this.child !== null;
  }

  /** 최근 로그 n줄 */
  recentLogs(count = 30): string[] {
    return this.logs.slice(-count);
  }

  clearLogs(): void {
    this.logs.length = 0;
  }

  appendLog(line: string): void {
    this.logs.push(line);
    if (this.logs.length > MAX_LOG_LINES) this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
  }

  /** /health 확인 */
  static async checkHealth(baseUrl: string, timeoutMs = 2_000): Promise<boolean> {
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(timeoutMs) });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * 실행하고 준비될 때까지 기다린다.
   * @param executable llama-server.exe 경로
   * @param args       실행 인자
   * @param baseUrl    준비 확인용 주소 (http://127.0.0.1:포트)
   * @param timeoutMs  준비 대기 최대 시간
   */
  start(executable: string, args: string[], baseUrl: string, timeoutMs: number): Promise<LaunchResult> {
    registerExitHook();
    this.ready = false;

    return new Promise((resolve) => {
      let sawOom = false;
      let settled = false;
      // 날짜별 로그 파일 (자정이 지나면 다음 줄부터 새 파일)
      const logFile = new DailyLogWriter(this.getLogsDir, this.name);

      let child: ChildProcessByStdio<null, Readable, Readable>;
      try {
        child = spawn(executable, args, {
          // DLL(CUDA 런타임 등)을 실행 파일 폴더에서 찾도록 작업 폴더를 맞춘다.
          cwd: path.dirname(executable),
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        // Node는 ENOENT·EACCES 등 일부만 "error" 이벤트로 알리고, 스마트 앱 컨트롤·WDAC 차단(UNKNOWN)은
        // spawn()에서 바로 예외를 던진다. 실패 결과로 바꿔야 안내와 CPU 대체 실행이 동작한다.
        logFile.end();
        resolve(spawnFailure(error instanceof Error ? error : new Error(String(error))));
        return;
      }
      this.child = child;

      // llama-server는 진행 상황을 주로 stderr로 출력한다.
      const onData = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        logFile.write(text);
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          this.appendLog(line);
          if (OOM_PATTERNS.some((pattern) => pattern.test(line))) sawOom = true;
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);

      const finish = (result: LaunchResult) => {
        if (settled) return;
        settled = true;
        clearInterval(pollTimer);
        clearTimeout(timeoutTimer);
        if (result.ok) this.ready = true;
        resolve(result);
      };

      child.on("error", (error) => {
        // 프로세스가 만들어지지 않았으면 exit 이벤트가 오지 않으므로 여기서 정리한다.
        if (child.pid === undefined) {
          logFile.end();
          if (this.child === child) this.child = null;
        }
        finish(spawnFailure(error));
      });

      child.on("exit", (code, signal) => {
        logFile.end();
        if (this.child === child) this.child = null;
        if (!settled) {
          finish({
            ok: false,
            oom: sawOom,
            message:
              `llama-server가 모델 로드 중 종료되었습니다(code=${code ?? "null"}, signal=${signal ?? "null"}). 최근 로그를 확인하세요.` +
              (looksAppControlExitCode(code) ? ` (${APP_CONTROL_HINT})` : ""),
          });
          return;
        }
        // 준비 완료 이후의 종료 = 비정상 종료 (stop()으로 끈 경우는 ready가 false)
        if (this.ready) {
          this.ready = false;
          const message = `llama-server(${this.name})가 비정상 종료되었습니다(code=${code ?? "null"}).`;
          this.appendLog(`[agent] ${message}`);
          this.onUnexpectedExit?.(message);
        }
      });

      // 0.5초 간격으로 준비 확인
      const pollTimer = setInterval(() => {
        void LlamaProcess.checkHealth(baseUrl, 1_000).then((healthy) => {
          // 같은 포트에 다른 실행(새 프로세스)이 떠 있을 수 있으므로 자기 프로세스일 때만 준비 완료로 본다.
          if (healthy && this.child === child) finish({ ok: true });
        });
      }, 500);

      const timeoutTimer = setTimeout(() => {
        // 이 호출이 띄운 프로세스만 끈다. (그사이 다른 실행이 this.child를 바꿨다면 그것은 건드리지 않음)
        if (this.child === child) void this.stop();
        else child.kill();
        // 시간 초과 전에 GPU 메모리 부족 로그가 보였다면 oom=true로 알려 레이어를 줄여 재시도하게 한다.
        finish({ ok: false, oom: sawOom, message: `모델 로드가 ${Math.round(timeoutMs / 1000)}초 안에 끝나지 않았습니다.` });
      }, timeoutMs);
    });
  }

  /** 종료 (최대 5초 대기 후 강제 종료) */
  stop(): Promise<void> {
    const child = this.child;
    this.ready = false;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        this.child = null;
        resolve();
        return;
      }
      const forceTimer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 5_000);
      child.once("exit", () => {
        clearTimeout(forceTimer);
        resolve();
      });
      // Windows에서 kill()은 TerminateProcess로 즉시 종료한다.
      child.kill();
      this.child = null;
    });
  }

  /** 동기 강제 종료 (Node 종료 훅 전용) */
  killNow(): void {
    this.child?.kill();
  }

}

/** 실행 파일 경로 (Windows는 .exe) */
export function llamaServerExecutable(binDir: string): string {
  return path.join(binDir, process.platform === "win32" ? "llama-server.exe" : "llama-server");
}
