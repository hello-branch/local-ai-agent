/**
 * HardwareProbe – 하드웨어 감지 (설계서 §4.4)
 * =============================================================================
 * 모델 로드 전에 RAM, CPU 코어, NVIDIA GPU(VRAM)를 확인한다.
 * 결과는 GPU 레이어 수 자동 계산과 CPU/CUDA 백엔드 선택에 쓰인다.
 *
 * 감지 방법
 *   - RAM, 논리 코어: Node.js os 모듈
 *   - 물리 코어: Windows는 PowerShell(Get-CimInstance Win32_Processor), 실패 시 논리 코어 ÷ 2
 *   - GPU: nvidia-smi (NVIDIA 드라이버에 포함). 없거나 실패하면 GPU 없음으로 처리
 *
 * 외부 명령은 모두 타임아웃을 두어, 드라이버 이상 등으로 멈춰도 서버 시작을 막지 않는다.
 */
import { execFile } from "node:child_process";
import os from "node:os";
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

/** NVIDIA GPU 감지 (첫 번째 GPU 기준) */
async function detectGpu(): Promise<HardwareInfo["gpu"]> {
  const output = await tryExec("nvidia-smi", [
    "--query-gpu=name,memory.total,memory.used",
    "--format=csv,noheader,nounits",
  ]);
  const firstLine = output?.trim().split(/\r?\n/)[0];
  if (!firstLine) return null;

  // 예: "NVIDIA GeForce GTX 1650, 4096, 312"  (단위: MiB)
  const [name, totalMiB, usedMiB] = firstLine.split(",").map((part) => part.trim());
  const total = Number(totalMiB);
  const used = Number(usedMiB);
  if (!name || !Number.isFinite(total) || total <= 0) return null;

  const MIB = 1024 * 1024;
  return {
    name,
    totalVramBytes: total * MIB,
    usedVramBytes: Number.isFinite(used) ? used * MIB : 0,
  };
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
