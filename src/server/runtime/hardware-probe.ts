/**
 * HardwareProbe – 하드웨어 감지 (설계서 §4.4)
 * =============================================================================
 * 모델 로드 전에 RAM, CPU 코어, NVIDIA GPU(VRAM)를 확인한다.
 * 결과는 GPU 레이어 수 자동 계산과 CPU/CUDA 백엔드 선택에 쓰인다.
 *
 * 감지 방법
 *   - RAM, 논리 코어: Node.js os 모듈
 *   - 물리 코어: Windows는 PowerShell(Get-CimInstance Win32_Processor), 실패 시 논리 코어 ÷ 2
 *   - GPU: nvidia-smi (NVIDIA 드라이버에 포함). PATH에 없으면 드라이버 기본 설치 위치(NVSMI 폴더)도 찾는다.
 *          모두 없거나 실패하면 GPU 없음으로 처리. 드라이버 버전도 함께 읽어 CUDA 12 지원 여부 판단에 쓴다.
 *
 * 외부 명령은 모두 타임아웃을 두어, 드라이버 이상 등으로 멈춰도 서버 시작을 막지 않는다.
 */
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { HardwareInfo } from "@/shared/types/runtime";

const execFileAsync = promisify(execFile);

/** 외부 명령 실행 (실패 시 null) */
async function tryExec(file: string, args: string[], timeoutMs = 5_000): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(file, args, { timeout: timeoutMs, windowsHide: true });
    return stdout;
  } catch {
    return null;
  }
}

/** 물리 코어 수 감지 */
async function detectPhysicalCores(logicalCores: number): Promise<number> {
  if (process.platform === "win32") {
    const output = await tryExec("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum",
    ]);
    const value = Number.parseInt(output?.trim() ?? "", 10);
    if (Number.isFinite(value) && value > 0) return value;
  } else if (process.platform === "linux") {
    // Linux: lscpu의 "Core(s) per socket × Socket(s)"
    const output = await tryExec("lscpu", []);
    const cores = Number(/Core\(s\) per socket:\s+(\d+)/.exec(output ?? "")?.[1]);
    const sockets = Number(/Socket\(s\):\s+(\d+)/.exec(output ?? "")?.[1]);
    if (cores > 0 && sockets > 0) return cores * sockets;
  }
  // 하이퍼스레딩 가정 (i7-8700K: 12 스레드 → 6 코어)
  return Math.max(1, Math.floor(logicalCores / 2));
}

/**
 * nvidia-smi 후보 경로 (앞에서부터 시도)
 *   1) PATH의 nvidia-smi – 최신(DCH) 드라이버는 C:\Windows\System32에 설치한다.
 *   2) C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe – 오래된(표준) 드라이버의 설치 위치. PATH에 없다.
 *   3) %SystemRoot%\System32\nvidia-smi.exe – PATH가 바뀐 환경 대비
 */
export function nvidiaSmiCandidates(env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== "win32") return ["nvidia-smi"];
  const programFiles = env.ProgramW6432 ?? env.ProgramFiles ?? "C:\\Program Files";
  const systemRoot = env.SystemRoot ?? "C:\\Windows";
  return [
    "nvidia-smi",
    path.win32.join(programFiles, "NVIDIA Corporation", "NVSMI", "nvidia-smi.exe"),
    path.win32.join(systemRoot, "System32", "nvidia-smi.exe"),
  ];
}

/** nvidia-smi 첫 실행은 드라이버 초기화로 수 초 걸릴 수 있어 넉넉히 기다린다. */
const NVIDIA_SMI_TIMEOUT_MS = 15_000;

/**
 * nvidia-smi --query-gpu=name,memory.total,memory.used,driver_version 출력의 첫 줄을 해석한다.
 * 예: "NVIDIA GeForce GTX 1650, 4096, 312, 537.58"  (메모리 단위: MiB)
 */
export function parseNvidiaSmiOutput(output: string | null): HardwareInfo["gpu"] {
  const firstLine = output?.trim().split(/\r?\n/)[0];
  if (!firstLine) return null;
  const [name, totalMiB, usedMiB, driverVersion] = firstLine.split(",").map((part) => part.trim());
  const total = Number(totalMiB);
  const used = Number(usedMiB);
  if (!name || !Number.isFinite(total) || total <= 0) return null;

  const MIB = 1024 * 1024;
  return {
    name,
    totalVramBytes: total * MIB,
    usedVramBytes: Number.isFinite(used) ? used * MIB : 0,
    ...(driverVersion && /^\d+(\.\d+)*$/.test(driverVersion) ? { driverVersion } : {}),
  };
}

/**
 * CUDA 12 빌드를 실행할 수 있는 최소 드라이버 버전 (CUDA 12.0 기준, 12.x는 하위 호환으로 같은 드라이버에서 동작)
 *   Windows 527.41 / Linux 525.60.13
 */
const CUDA12_MIN_DRIVER: Record<"win32" | "other", number[]> = { win32: [527, 41], other: [525, 60, 13] };

/** 드라이버가 CUDA 12를 지원하는지. 버전을 모르면 판단하지 않고 true(실행해 보고 실패하면 CPU로 대체) */
export function driverSupportsCuda12(driverVersion: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (!driverVersion) return true;
  const actual = driverVersion.split(".").map(Number);
  if (actual.some((part) => !Number.isFinite(part))) return true;
  const required = CUDA12_MIN_DRIVER[platform === "win32" ? "win32" : "other"];
  for (let i = 0; i < required.length; i += 1) {
    const a = actual[i] ?? 0;
    const r = required[i]!;
    if (a !== r) return a > r;
  }
  return true;
}

/** NVIDIA GPU 감지 (첫 번째 GPU 기준). nvidia-smi를 PATH와 드라이버 기본 설치 위치에서 차례로 찾는다. */
async function detectGpu(): Promise<HardwareInfo["gpu"]> {
  for (const candidate of nvidiaSmiCandidates()) {
    const output = await tryExec(
      candidate,
      ["--query-gpu=name,memory.total,memory.used,driver_version", "--format=csv,noheader,nounits"],
      NVIDIA_SMI_TIMEOUT_MS,
    );
    const gpu = parseNvidiaSmiOutput(output);
    if (gpu) return gpu;
  }
  return null;
}

/** 하드웨어 정보 전체 감지 */
export async function probeHardware(): Promise<HardwareInfo> {
  const cpus = os.cpus();
  const logicalCores = cpus.length || 1;
  const [physicalCores, gpu] = await Promise.all([detectPhysicalCores(logicalCores), detectGpu()]);

  return {
    cpuModel: cpus[0]?.model.trim() ?? "알 수 없음",
    logicalCores,
    physicalCores,
    totalRamBytes: os.totalmem(),
    freeRamBytes: os.freemem(),
    gpu,
  };
}
