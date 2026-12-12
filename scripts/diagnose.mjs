/**
 * 실행 환경 점검 (폐쇄망 반입 후 "화면 스타일이 깨짐", "llama-server가 안 뜸" 등 문제 진단)
 * =============================================================================
 * 실행:
 *   npm run diagnose                 # 점검만 (아무것도 바꾸지 않음)
 *   npm run diagnose -- --fix        # 자동으로 고칠 수 있는 항목을 고친 뒤 다시 점검
 *   diagnose.bat [--fix]             # 오프라인 패키지에서
 *
 * 점검 항목
 *   1) Node.js 버전 (22.13 이상, node:sqlite)
 *   2) 폴더 구성 (실행 방식 판별: 개발 폴더 / 오프라인 패키지, 설정 파일, 모델, llama-server 실행 파일)
 *   3) Windows 보안 차단
 *      - 스마트 앱 컨트롤 상태
 *      - "인터넷에서 받은 파일" 표시(Zone.Identifier) – 스마트 앱 컨트롤이 이 표시가 있는 서명 없는 파일을 막는다
 *      - llama-server.exe 시험 실행 (차단·DLL 누락·CPU 미지원을 종료 코드로 구분)
 *      - 네이티브 모듈(.node) 시험 로드 (Tailwind CSS·Next.js 컴파일러·DuckDB·sharp 등)
 *      - 이벤트 뷰어 CodeIntegrity 차단 기록 (최근 3일, 이 폴더의 파일만)
 *   4) 포트 사용 여부, 최근 llama-server 로그의 오류 줄
 *   5) 이 PC 브라우저 버전 (Tailwind CSS v4는 Chrome·Edge 111 이상 필요)
 *
 * --fix 가 하는 일 (되돌릴 필요가 없는 것만)
 *   - bin/·node_modules/ 등의 Zone.Identifier 표시 제거 (PowerShell Unblock-File과 같음)
 *   - 개발 모드에서 다른 PC에서 만든 .next 캐시 삭제 (npm run dev가 다시 만든다. 운영 빌드가 있으면 지우지 않음)
 *
 * 이 스크립트는 Node 버전이 낮아도 끝까지 실행되도록 최신 API(fs.readdirSync recursive 등)를 쓰지 않는다.
 * 프로젝트 node_modules 없이(오프라인 패키지) 동작한다.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJsoncFile, configFilePath } from "./lib/jsonc-config.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appRoot = process.env.LAA_APP_ROOT ?? projectRoot;
const FIX = process.argv.includes("--fix");
const isWindows = process.platform === "win32";

// ---------------------------------------------------------------------------
// 결과 기록
// ---------------------------------------------------------------------------
/** @type {{ level: "ok" | "warn" | "fail" | "info", title: string, detail?: string, fix?: string }[]} */
const results = [];
const LABEL = { ok: "[정상]", warn: "[주의]", fail: "[실패]", info: "[정보]" };

function report(level, title, detail, fix) {
  results.push({ level, title, detail, fix });
  console.log(`${LABEL[level]} ${title}`);
  if (detail) for (const line of String(detail).split("\n")) console.log(`        ${line}`);
}
function section(name) {
  console.log(`\n── ${name} ${"─".repeat(Math.max(0, 60 - name.length))}`);
}
const rel = (file) => path.relative(appRoot, file) || ".";
const exists = (file) => {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
};

/** 하위 폴더까지 파일을 찾는다 (Node 버전과 무관하게 동작하도록 직접 순회) */
function walk(dir, filter, out = [], depth = 0) {
  if (depth > 12) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, filter, out, depth + 1);
    else if (entry.isFile() && filter(full)) out.push(full);
  }
  return out;
}

/** reg query 결과에서 값 하나를 읽는다 (없으면 null) */
function regValue(key, name) {
  const r = spawnSync("reg", ["query", key, "/v", name], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0 || !r.stdout) return null;
  const match = r.stdout.match(new RegExp(`${name}\\s+REG_\\w+\\s+(.+)`));
  return match ? match[1].trim() : null;
}

// Windows NTSTATUS 종료 코드 (spawnSync는 부호 없는 32비트로 돌려준다)
const EXIT = {
  INVALID_IMAGE_HASH: 0xc0000428, // 서명·해시 검증 실패 (애플리케이션 제어 차단)
  APP_CONTROL_BLOCKED: 0x800711c7, // "An Application Control policy has blocked this file"
  INTEGRITY_POLICY_VIOLATION: 0xc0e90002, // STATUS_SYSTEM_INTEGRITY_POLICY_VIOLATION (스마트 앱 컨트롤·WDAC 차단)
  DLL_NOT_FOUND: 0xc0000135, // 필요한 DLL 없음
  ENTRY_POINT_NOT_FOUND: 0xc0000139, // DLL 버전 불일치
  ILLEGAL_INSTRUCTION: 0xc000001d, // CPU가 지원하지 않는 명령어 (AVX2 등)
  BAD_IMAGE: 0xc000007b, // 32/64비트 불일치·손상된 DLL
  ACCESS_VIOLATION: 0xc0000005,
};

function describeExit(status) {
  const code = status >>> 0;
  const hex = `0x${code.toString(16).toUpperCase()}`;
  switch (code) {
    case EXIT.INVALID_IMAGE_HASH:
    case EXIT.APP_CONTROL_BLOCKED:
    case EXIT.INTEGRITY_POLICY_VIOLATION:
      return { kind: "blocked", text: `Windows 애플리케이션 제어(스마트 앱 컨트롤·WDAC)가 차단 (${hex})` };
    case EXIT.DLL_NOT_FOUND:
      return { kind: "dll", text: `필요한 DLL을 찾지 못함 (${hex})` };
    case EXIT.ENTRY_POINT_NOT_FOUND:
    case EXIT.BAD_IMAGE:
      return { kind: "dll", text: `DLL 버전이 맞지 않거나 손상됨 (${hex})` };
    case EXIT.ILLEGAL_INSTRUCTION:
      return { kind: "cpu", text: `이 PC의 CPU가 지원하지 않는 명령어 (${hex})` };
    case EXIT.ACCESS_VIOLATION:
      return { kind: "crash", text: `비정상 종료 (${hex})` };
    default:
      return { kind: "other", text: `종료 코드 ${status} (${hex})` };
  }
}

function isSpawnBlocked(error) {
  return Boolean(error) && (["UNKNOWN", "EPERM", "EACCES"].includes(error.code) || /Application Control|blocked/i.test(error.message));
}

console.log("로컬 AI Agent 실행 환경 점검");
console.log(`폴더: ${appRoot}`);
console.log(`일시: ${new Date().toLocaleString()}   모드: ${FIX ? "점검 + 자동 수정(--fix)" : "점검만 (자동 수정은 --fix)"}`);

// ---------------------------------------------------------------------------
// 1) Node.js
// ---------------------------------------------------------------------------
section("1. Node.js");
{
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 13)) {
    report("ok", `Node.js ${process.versions.node} (${process.execPath})`);
  } else {
    report(
      "fail",
      `Node.js ${process.versions.node}: 22.13 이상이 필요합니다`,
      `사용 중인 node: ${process.execPath}`,
      "외부망에서 Node.js 22 LTS(22.13 이상) Windows zip(Portable)을 받아 반입한 뒤, 그 node.exe로 실행하세요. 오프라인 패키지에는 node/ 폴더로 넣을 수 있습니다(npm run package -- --node <폴더>).",
    );
  }
  const sqlite = spawnSync(process.execPath, ["-e", "require('node:sqlite')"], { encoding: "utf8", windowsHide: true });
  if (sqlite.status === 0) report("ok", "node:sqlite 사용 가능");
  else report("fail", "node:sqlite를 불러오지 못합니다 (DB를 열 수 없음)", firstLine(sqlite.stderr), "Node.js 22.13 이상으로 바꾸세요.");
}

function firstLine(text) {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const errorLine = lines.find((l) => /Error|error:|오류/.test(l));
  return (errorLine ?? lines[0] ?? "").slice(0, 300);
}

// ---------------------------------------------------------------------------
// 2) 폴더 구성
// ---------------------------------------------------------------------------
section("2. 폴더 구성");
const nodeModulesDir = path.join(appRoot, "node_modules");
const standaloneDir = path.join(appRoot, ".next", "standalone");
const hasNodeModules = exists(nodeModulesDir);
const hasStandalone = exists(path.join(standaloneDir, "server.js"));
const hasStaticBuild = exists(path.join(appRoot, ".next", "static"));
/** "dev": 개발 폴더(npm run dev 가능) / "package": 오프라인 패키지(start.bat) / "broken" */
const layout = hasNodeModules ? "dev" : hasStandalone ? "package" : "broken";

if (layout === "dev") {
  report("info", "개발 폴더 구성 (node_modules 있음): npm run dev 또는 npm run build 후 npm start로 실행");
  if (hasStandalone && hasStaticBuild) report("ok", "운영 빌드(.next/standalone) 있음: npm start로 실행 가능");
  else
    report(
      "warn",
      "운영 빌드가 없습니다. 폐쇄망에서 npm run dev는 CSS를 실행 중에 만들기 때문에 네이티브 모듈 차단에 취약합니다",
      undefined,
      "외부망 PC에서 npm run build → npm run package로 오프라인 패키지를 만들어 반입하고 start.bat으로 실행하세요. CSS가 빌드 때 미리 만들어져 폐쇄망 PC에서는 Tailwind 네이티브 모듈이 필요 없습니다.",
    );
} else if (layout === "package") {
  report("info", "오프라인 패키지 구성: start.bat(또는 node scripts\\start-standalone.mjs)으로 실행");
  if (!hasStaticBuild)
    report("fail", ".next/static 폴더가 없습니다 (화면 스타일·스크립트가 로드되지 않음)", undefined, "패키지를 다시 만들거나 .next 폴더 전체를 다시 복사하세요.");
} else {
  report(
    "fail",
    "node_modules도 운영 빌드(.next/standalone)도 없습니다. 실행할 수 없는 구성입니다",
    undefined,
    "외부망 PC에서 npm run build → npm run package로 만든 패키지 폴더 전체를 반입하세요. git clone만 하면 node_modules·bin·모델이 빠집니다.",
  );
}

// 설정 파일
let config = null;
const configFile = configFilePath(appRoot);
if (!exists(configFile)) {
  if (layout === "package" && exists(path.join(appRoot, "config.default")))
    report("info", "config/agent.config.jsonc 없음: start.bat 첫 실행 때 config.default에서 만들어집니다 (기본값으로 점검)");
  else report("fail", `설정 파일이 없습니다: ${rel(configFile)}`, undefined, "config 폴더를 함께 복사하세요.");
  const fallback = path.join(appRoot, "config.default", "agent.config.jsonc");
  if (exists(fallback)) config = safeReadConfig(fallback);
} else {
  config = safeReadConfig(configFile);
}

function safeReadConfig(file) {
  try {
    const value = readJsoncFile(file);
    report("ok", `설정 파일 읽기: ${rel(file)}`);
    return value;
  } catch (error) {
    report("fail", `설정 파일을 해석하지 못했습니다: ${rel(file)}`, error.message, "쉼표·따옴표·괄호를 확인하거나 config.default(또는 git의 원본)로 되돌리세요.");
    return null;
  }
}

const runtime = config?.runtime ?? {};
const embedding = config?.embedding ?? {};
const completion = config?.completion ?? {};
const resolve = (p, fallback) => path.resolve(appRoot, p ?? fallback);
const cpuBinDir = resolve(runtime.cpuBinDir, "bin/llama-cpu-avx2");
const cudaBinDir = resolve(runtime.cudaBinDir, "bin/llama-cuda12");
const modelsDir = resolve(config?.paths?.modelsDir, "data/models");
const logsDir = resolve(config?.paths?.logsDir, "data/logs");
const exeName = isWindows ? "llama-server.exe" : "llama-server";
const cpuExe = path.join(cpuBinDir, exeName);
const cudaExe = path.join(cudaBinDir, exeName);
const manageProcess = runtime.manageProcess !== false;
/** NVIDIA GPU 감지 여부 (CUDA 빌드가 있을 때만 확인) */
let hasGpu = false;

if (config) {
  if (manageProcess) report("ok", "runtime.manageProcess = true (앱이 llama-server를 직접 실행)");
  else
    report(
      "warn",
      `runtime.manageProcess = false: 앱이 llama-server를 실행하지 않고 ${runtime.externalBaseUrl ?? "(주소 없음)"}에 접속만 합니다`,
      "개발 PC에서 모의 서버(npm run mock:llama)용으로 바꾼 설정을 그대로 가져왔을 수 있습니다.",
      "config/agent.config.jsonc의 runtime.manageProcess, embedding.manageProcess, completion.manageProcess를 true로 바꾸세요.",
    );
  if (embedding.manageProcess === false) report("warn", `embedding.manageProcess = false: 임베딩 서버 ${embedding.externalBaseUrl ?? ""}에 접속만 합니다`);
}

// llama-server 실행 파일
const hasCpuExe = exists(cpuExe);
const hasCudaExe = exists(cudaExe);
if (hasCpuExe) report("ok", `CPU용 llama-server 있음: ${rel(cpuExe)}`);
if (hasCudaExe) report("ok", `GPU(CUDA)용 llama-server 있음: ${rel(cudaExe)}`);
if (!hasCpuExe && !hasCudaExe && manageProcess)
  report(
    "fail",
    `llama-server.exe가 없습니다 (${rel(cpuExe)}, ${rel(cudaExe)})`,
    "bin/ 폴더는 git에 올라가지 않으므로 git clone·일부 복사로는 빠집니다.",
    "외부망에서 llama.cpp Windows 빌드를 받아 bin/llama-cpu-avx2(필요하면 bin/llama-cuda12)에 넣으세요 (bin/README.md 참고).",
  );
else if (!hasCpuExe && manageProcess)
  report("warn", "CPU용 llama-server가 없습니다. GPU가 없거나 NVIDIA 드라이버가 없으면 실행할 수 없습니다", undefined, "bin/llama-cpu-avx2에도 CPU 빌드를 넣어 두세요.");

// ---------------------------------------------------------------------------
// GPU (앱과 같은 방식으로 감지: src/server/runtime/hardware-probe.ts의 nvidiaSmiCandidates·driverSupportsCuda12와 맞춘다)
// ---------------------------------------------------------------------------
section("2-1. GPU");

/** 앱과 같은 nvidia-smi 후보 경로 (PATH → 오래된 드라이버의 NVSMI 폴더 → System32) */
function nvidiaSmiCandidates() {
  if (!isWindows) return ["nvidia-smi"];
  const programFiles = process.env.ProgramW6432 ?? process.env.ProgramFiles ?? "C:\\Program Files";
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  return [
    "nvidia-smi",
    path.win32.join(programFiles, "NVIDIA Corporation", "NVSMI", "nvidia-smi.exe"),
    path.win32.join(systemRoot, "System32", "nvidia-smi.exe"),
  ];
}
/** CUDA 12 최소 드라이버 (Windows 527.41 / Linux 525.60.13). 버전을 모르면 true */
function driverSupportsCuda12(version) {
  if (!version) return true;
  const actual = version.split(".").map(Number);
  if (actual.some((part) => !Number.isFinite(part))) return true;
  const required = isWindows ? [527, 41] : [525, 60, 13];
  for (let i = 0; i < required.length; i += 1) {
    const a = actual[i] ?? 0;
    if (a !== required[i]) return a > required[i];
  }
  return true;
}

// Windows가 인식한 NVIDIA 장치 (드라이버가 없어도 PCI 제조사 ID VEN_10DE로 알 수 있다)
let nvidiaAdapters = [];
if (isWindows) {
  const ps = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_VideoController | ForEach-Object { '{0}|{1}|{2}' -f $_.Name, $_.PNPDeviceID, $_.DriverVersion }",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 30000 },
  );
  const adapters = (ps.stdout ?? "")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [name, pnp, driver] = line.split("|");
      return { name: name?.trim() ?? "", pnp: pnp ?? "", driver: driver?.trim() ?? "" };
    });
  nvidiaAdapters = adapters.filter((a) => /VEN_10DE/i.test(a.pnp) || /nvidia/i.test(a.name));
  const others = adapters.filter((a) => !nvidiaAdapters.includes(a)).map((a) => a.name);
  if (others.length > 0) report("info", `그 밖의 그래픽 장치: ${others.join(", ")} (llama-server는 NVIDIA GPU만 사용)`);
}

// nvidia-smi
let smiResult = null;
const smiFailures = [];
for (const candidate of nvidiaSmiCandidates()) {
  if (candidate !== "nvidia-smi" && !exists(candidate)) continue;
  const r = spawnSync(candidate, ["--query-gpu=name,memory.total,memory.used,driver_version", "--format=csv,noheader,nounits"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
  });
  if (r.error?.code === "ENOENT") continue;
  const line = (r.stdout ?? "").trim().split(/\r?\n/)[0] ?? "";
  const [name, total, used, driver] = line.split(",").map((part) => part.trim());
  if (r.status === 0 && name && Number(total) > 0) {
    smiResult = { candidate, name, totalMiB: Number(total), usedMiB: Number(used) || 0, driver: /^\d+(\.\d+)*$/.test(driver ?? "") ? driver : undefined };
    break;
  }
  smiFailures.push(`${candidate}: ${r.error ? r.error.message : firstLine(`${r.stdout ?? ""}${r.stderr ?? ""}`) || `종료 코드 ${r.status}`}`);
}

if (smiResult) {
  hasGpu = true;
  const { name, totalMiB, usedMiB, driver, candidate } = smiResult;
  report(
    "ok",
    `NVIDIA GPU: ${name}, VRAM ${(totalMiB / 1024).toFixed(1)} GB (사용 중 ${(usedMiB / 1024).toFixed(1)} GB), 드라이버 ${driver ?? "?"}`,
    candidate === "nvidia-smi" ? undefined : `nvidia-smi 위치: ${candidate} (PATH에 없는 오래된 드라이버 설치 위치. 이 버전의 앱은 이 위치도 찾습니다)`,
  );
  if (!driverSupportsCuda12(driver))
    report(
      "warn",
      `NVIDIA 드라이버 ${driver}는 CUDA 12를 지원하지 않습니다. 앱이 GPU 대신 CPU로 실행합니다`,
      undefined,
      `GPU를 쓰려면 외부망에서 ${name}용 최신 NVIDIA 드라이버(${isWindows ? "527.41" : "525.60.13"} 이상) 오프라인 설치 파일을 받아 설치하세요.`,
    );
  if (totalMiB <= 6 * 1024)
    report("info", `VRAM ${(totalMiB / 1024).toFixed(0)} GB: 모델이 VRAM보다 크면 일부 레이어만 GPU에 올리고 나머지는 CPU로 처리합니다 (정상 동작)`);
  if (!hasCudaExe && manageProcess)
    report(
      "warn",
      `GPU가 있지만 CUDA용 llama-server가 없어 CPU로만 실행합니다 (${rel(cudaExe)})`,
      undefined,
      "llama.cpp의 win-cuda-12.x-x64 빌드와 같은 릴리스의 cudart zip DLL을 bin/llama-cuda12에 넣으세요 (bin/README.md 참고).",
    );
} else if (nvidiaAdapters.length > 0) {
  const names = nvidiaAdapters.map((a) => `${a.name}${a.driver ? ` (드라이버 ${a.driver})` : ""}`).join(", ");
  report(
    "fail",
    `Windows는 NVIDIA 장치를 인식하지만 nvidia-smi로 GPU를 확인하지 못했습니다. 앱이 GPU 없음으로 판단해 CPU로 실행합니다`,
    [`장치: ${names}`, ...(smiFailures.length > 0 ? smiFailures : ["nvidia-smi를 찾지 못함 (PATH, NVSMI 폴더, System32)"])].join("\n"),
    "NVIDIA 드라이버가 설치되지 않았거나(장치 이름이 '기본 디스플레이 어댑터'로 보이면 드라이버 없음) 손상되었습니다. 외부망에서 해당 GPU용 NVIDIA 드라이버 오프라인 설치 파일을 받아 설치한 뒤 다시 점검하세요.",
  );
} else {
  report("info", "NVIDIA GPU 없음: CPU 빌드로 실행합니다");
}

if (hasCudaExe && (hasGpu || runtime.backend === "cuda")) {
  const cudart = fs.readdirSync(cudaBinDir).filter((f) => /^cudart64_.*\.dll$/i.test(f));
  if (cudart.length === 0)
    report("warn", "CUDA 빌드 폴더에 cudart64_*.dll이 없습니다", undefined, "같은 릴리스의 cudart-llama-bin-win-cuda-*.zip DLL을 bin/llama-cuda12에 함께 넣으세요.");
}

// 모델
section("2-2. 모델·캐시");
const ggufFiles = exists(modelsDir) ? walk(modelsDir, (f) => /\.gguf$/i.test(f)) : [];
if (ggufFiles.length > 0) {
  const list = ggufFiles.map((f) => `${rel(f)} (${(fs.statSync(f).size / 1024 ** 3).toFixed(2)} GB)`).join("\n");
  report("ok", `모델 파일 ${ggufFiles.length}개`, list);
  const tiny = ggufFiles.filter((f) => fs.statSync(f).size < 1024 * 1024);
  if (tiny.length > 0)
    report("fail", "크기가 1MB 미만인 모델 파일이 있습니다 (복사가 덜 되었거나 Git LFS 포인터 파일)", tiny.map(rel).join("\n"), "원본 GGUF 파일을 다시 복사하세요.");
} else if (manageProcess) {
  report("fail", `모델 파일(*.gguf)이 없습니다: ${rel(modelsDir)}`, "data/ 폴더는 git에 올라가지 않습니다.", "GGUF 모델 파일을 data/models에 복사하세요 (파일명은 관리 → 모델 목록 또는 config/models.jsonc와 같아야 함).");
}

// 개발 모드 .next 캐시
const nextDir = path.join(appRoot, ".next");
if (layout === "dev" && exists(nextDir) && !hasStandalone) {
  if (FIX) {
    try {
      fs.rmSync(nextDir, { recursive: true, force: true });
      report("ok", "[수정함] 다른 PC에서 만든 .next 개발 캐시를 지웠습니다 (npm run dev가 다시 만듭니다)");
    } catch (error) {
      report("warn", ".next 캐시를 지우지 못했습니다 (실행 중인 dev 서버를 먼저 끄세요)", error.message);
    }
  } else {
    report(
      "info",
      ".next 개발 캐시가 있습니다. 다른 PC에서 복사해 왔다면 그 PC의 절대 경로가 들어 있어 문제를 일으킬 수 있습니다",
      undefined,
      "dev 서버를 끄고 .next 폴더를 지운 뒤 다시 npm run dev (--fix가 대신 지웁니다).",
    );
  }
}

// ---------------------------------------------------------------------------
// 3) Windows 보안 차단
// ---------------------------------------------------------------------------
if (isWindows) {
  section("3. Windows 보안 차단");

  // 스마트 앱 컨트롤 상태: 0 꺼짐, 1 켜짐(차단), 2 평가 모드
  const sac = regValue("HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy", "VerifiedAndReputablePolicyState");
  const sacState = sac === null ? null : Number.parseInt(sac, 16);
  if (sacState === 1)
    report(
      "warn",
      "스마트 앱 컨트롤: 켜짐 – 서명 없는 llama-server.exe·네이티브 모듈(.node)을 차단할 수 있습니다",
      undefined,
      "Windows 보안 → 앱 및 브라우저 컨트롤 → 스마트 앱 컨트롤 설정에서 끌 수 있습니다(한 번 끄면 Windows 재설치 전까지 다시 켤 수 없음). 기관 PC라면 보안 담당자와 먼저 협의하세요.",
    );
  else if (sacState === 2) report("info", "스마트 앱 컨트롤: 평가 모드 (Windows가 자동으로 켤 수 있음)");
  else if (sacState === 0) report("ok", "스마트 앱 컨트롤: 꺼짐");
  else report("info", "스마트 앱 컨트롤: 상태를 확인하지 못함 (Windows 10 이하이거나 해당 없음)");

  // "인터넷에서 받은 파일" 표시
  const motwTargets = [
    path.join(appRoot, "bin"),
    path.join(appRoot, "node"),
    path.join(appRoot, "scripts"),
    nodeModulesDir,
    path.join(standaloneDir, "node_modules"),
  ].filter(exists);
  const binaryLike = (f) => /\.(exe|dll|node|bat|cmd|ps1|mjs|js)$/i.test(f);
  const marked = [];
  for (const dir of motwTargets) {
    // node_modules는 파일이 많으므로 실행 파일 성격만 확인한다.
    for (const file of walk(dir, binaryLike)) {
      if (exists(`${file}:Zone.Identifier`)) marked.push(file);
    }
  }
  if (marked.length === 0) {
    report("ok", "\"인터넷에서 받은 파일\" 표시가 붙은 실행 파일 없음");
  } else if (FIX) {
    let removed = 0;
    for (const file of marked) {
      try {
        fs.unlinkSync(`${file}:Zone.Identifier`);
        removed += 1;
      } catch {
        // 권한 문제 등은 아래 개수 차이로 보고
      }
    }
    report(removed === marked.length ? "ok" : "warn", `[수정함] "인터넷에서 받은 파일" 표시 제거: ${removed}/${marked.length}개`);
  } else {
    const sample = marked.slice(0, 8).map(rel).join("\n") + (marked.length > 8 ? `\n… 외 ${marked.length - 8}개` : "");
    report(
      "warn",
      `"인터넷에서 받은 파일" 표시가 붙은 실행 파일 ${marked.length}개 (스마트 앱 컨트롤 차단 원인)`,
      sample,
      "npm run diagnose -- --fix 로 표시를 지우세요. 직접 하려면 PowerShell: Get-ChildItem -Recurse bin, node_modules | Unblock-File",
    );
  }

  // llama-server 시험 실행
  for (const [label, exe] of [
    ["CPU", cpuExe],
    ["GPU(CUDA)", cudaExe],
  ]) {
    if (!exists(exe)) continue;
    // GPU가 없으면 backend=auto가 CUDA 빌드를 쓰지 않으므로, 실패해도 지금은 영향이 없다.
    const unused = label.startsWith("GPU") && !hasGpu && runtime.backend !== "cuda";
    const failLevel = unused ? "warn" : "fail";
    const fallsBack = label.startsWith("GPU") && !unused && (runtime.backend ?? "auto") === "auto" && hasCpuExe;
    const unusedNote = unused
      ? "이 PC에는 NVIDIA GPU가 없어 CUDA 빌드를 쓰지 않으므로 지금은 영향이 없습니다."
      : fallsBack
        ? "backend=auto이므로 앱은 CPU 빌드로 대체 실행합니다(동작은 하지만 느림). GPU를 쓰려면 아래 조치가 필요합니다."
        : undefined;
    const r = spawnSync(exe, ["--version"], { cwd: path.dirname(exe), encoding: "utf8", windowsHide: true, timeout: 30000 });
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    if (r.error && isSpawnBlocked(r.error)) {
      report(
        failLevel,
        `${label} llama-server 실행이 차단되었습니다 (${r.error.code})`,
        [r.error.message, unusedNote].filter(Boolean).join("\n"),
        "Windows 애플리케이션 제어(스마트 앱 컨트롤·WDAC) 또는 백신 차단입니다. --fix로 \"인터넷에서 받은 파일\" 표시를 지운 뒤 다시 점검하고, 그래도 막히면 보안 담당자에게 bin 폴더 허용 등록을 요청하세요(아래 CodeIntegrity 기록 참고).",
      );
    } else if (r.error && r.error.code === "ETIMEDOUT") {
      report("warn", `${label} llama-server --version이 30초 안에 끝나지 않았습니다`, "백신 검사로 느려졌을 수 있습니다.");
    } else if (r.error) {
      report(failLevel, `${label} llama-server를 실행하지 못했습니다 (${r.error.code})`, r.error.message);
    } else if (r.status === 0 || /version/i.test(output)) {
      const version = output.split(/\r?\n/).find((l) => /version/i.test(l)) ?? "";
      report("ok", `${label} llama-server 시험 실행 성공 ${version.trim()}`);
    } else {
      const d = describeExit(r.status);
      const fixes = {
        blocked: "보안 담당자에게 bin 폴더(llama-server.exe·DLL) 허용 등록을 요청하세요. 개인 PC라면 --fix 후 다시 점검하세요.",
        dll: label.startsWith("GPU")
          ? "CUDA 빌드 폴더에 cudart64_12.dll·cublas64_12.dll 등이 함께 있는지, NVIDIA 드라이버가 설치되어 있는지 확인하세요. 같은 릴리스의 zip에서 모든 DLL을 함께 복사해야 합니다."
          : "llama-server.exe와 같은 폴더의 DLL(ggml*.dll, llama*.dll, libomp.dll 등)이 모두 있는지 확인하세요. 같은 릴리스 zip의 파일 전체를 복사해야 합니다. 그래도 실패하면 Microsoft Visual C++ 재배포 패키지(x64) 설치가 필요할 수 있습니다.",
        cpu: "이 PC의 CPU가 빌드가 요구하는 명령어(AVX2 등)를 지원하지 않습니다. llama.cpp 릴리스의 다른 CPU 빌드(예: noavx/avx)를 받아 bin/llama-cpu-avx2에 넣으세요.",
        crash: "파일이 손상되었을 수 있습니다. bin 폴더를 다시 복사하세요.",
        other: "아래 출력과 data/logs의 llama 로그를 확인하세요.",
      };
      report(failLevel, `${label} llama-server 시험 실행 실패: ${d.text}`, [firstLine(output), unusedNote].filter(Boolean).join("\n") || undefined, fixes[d.kind]);
    }
  }

  // 네이티브 모듈 시험 로드 (각각 별도 프로세스: 차단되어도 점검이 멈추지 않게)
  const roots = [nodeModulesDir, path.join(standaloneDir, "node_modules")].filter(exists);
  const nativeFiles = [];
  for (const dir of roots) nativeFiles.push(...walk(dir, (f) => /\.node$/i.test(f) && !/(linux|darwin|android|freebsd)/i.test(f)));
  const roleOf = (file) => {
    if (/next-swc/i.test(file)) return { role: "Next.js 컴파일러 (npm run dev에서 화면 생성)", critical: layout === "dev" };
    if (/lightningcss|tailwindcss-oxide/i.test(file)) return { role: "Tailwind CSS (npm run dev에서 화면 스타일 생성)", critical: layout === "dev" };
    if (/duckdb/i.test(file)) return { role: "DuckDB (데이터 질의 Tool)", critical: false };
    if (/sharp/i.test(file)) return { role: "sharp (이미지 전처리·OCR)", critical: false };
    if (/canvas|skia/i.test(file)) return { role: "canvas (PDF 페이지 렌더링)", critical: false };
    return { role: "개발 도구 (실행에는 영향 없음)", critical: false, minor: true };
  };
  if (nativeFiles.length === 0) report("info", "네이티브 모듈(.node) 없음");
  for (const file of nativeFiles) {
    const { role, critical, minor } = roleOf(file);
    const r = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(file)})`], { encoding: "utf8", windowsHide: true, timeout: 60000 });
    if (r.status === 0) {
      report("ok", `${role}: ${path.basename(file)} 로드 성공`);
      continue;
    }
    const message = firstLine(r.stderr) || (r.error ? r.error.message : `종료 코드 ${r.status}`);
    const blocked = /Application Control|0x800711C7|blocked|차단|UNKNOWN|EPERM|EACCES|not a valid Win32/i.test(message);
    report(
      minor ? "info" : critical ? "fail" : "warn",
      `${role}: ${path.basename(file)} 로드 실패${blocked ? " (보안 차단으로 보임)" : ""}`,
      message,
      critical
        ? "이 모듈이 막히면 npm run dev 화면이 스타일 없이 뜨거나 컴파일이 실패합니다. --fix 후 다시 점검하고, 그래도 막히면 외부망에서 npm run build → npm run package로 만든 패키지를 start.bat으로 실행하세요(이 모듈이 필요 없음)."
        : minor
          ? undefined
          : "해당 기능만 쓸 수 없고 나머지는 동작합니다. --fix 후 다시 점검하거나 보안 담당자에게 허용 등록을 요청하세요.",
    );
  }

  // CodeIntegrity 차단 기록 (3077 차단, 3033 서명 수준 미달, 3076 감사 모드에서 차단 예정)
  const folderNoDrive = appRoot.replace(/^[A-Za-z]:/, "").toLowerCase();
  const ps = [
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-CodeIntegrity/Operational'; Id = 3033, 3076, 3077; StartTime = (Get-Date).AddDays(-3) } -MaxEvents 500 -ErrorAction SilentlyContinue |",
    "  ForEach-Object { '{0}|{1}|{2}' -f $_.Id, $_.TimeCreated.ToString('yyyy-MM-dd HH:mm'), ($_.Message -replace '\\s+', ' ') }",
  ].join("\n");
  const ev = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 60000 });
  if (ev.error || ev.status !== 0) {
    report("info", "CodeIntegrity 이벤트 기록을 읽지 못했습니다 (관리자 권한이 필요할 수 있음)");
  } else {
    const hits = new Map();
    for (const line of ev.stdout.split(/\r?\n/)) {
      if (!line.toLowerCase().includes(folderNoDrive)) continue;
      const [id, time, message] = line.split("|");
      const file = message?.match(/\\Device\\\S+?\.(exe|dll|node)/i)?.[0] ?? message?.slice(0, 160) ?? "";
      // \Device\HarddiskVolumeN\<폴더>\bin\... → bin\... (같은 이름 파일이 여러 폴더에 있어 구분이 필요)
      const lower = file.toLowerCase();
      const at = lower.indexOf(folderNoDrive);
      const shown = at >= 0 ? file.slice(at + folderNoDrive.length).replace(/^[\\/]+/, "") : path.basename(file);
      const key = `${id}|${shown}`;
      if (!hits.has(key)) hits.set(key, { id, time, file: shown });
    }
    if (hits.size === 0) {
      report("ok", "최근 3일간 이 폴더 파일에 대한 CodeIntegrity 차단 기록 없음");
    } else {
      const list = [...hits.values()]
        .slice(0, 12)
        .map((h) => `${h.time} 이벤트 ${h.id}${h.id === "3076" ? "(감사)" : ""}: ${h.file}`)
        .join("\n") + "\n(이 점검의 시험 실행으로 방금 생긴 기록도 포함됩니다)";
      const enforced = [...hits.values()].some((h) => h.id !== "3076");
      report(
        enforced ? "fail" : "warn",
        `CodeIntegrity ${enforced ? "차단" : "감사"} 기록 ${hits.size}건 (이 폴더의 파일)`,
        list,
        "Windows 애플리케이션 제어가 위 파일을 막았습니다. 스마트 앱 컨트롤이면 Windows 보안에서 끄고, WDAC·기관 정책이면 보안 담당자에게 위 파일(또는 폴더)의 허용 등록을 요청하세요. 이벤트 뷰어 → 응용 프로그램 및 서비스 로그 → Microsoft → Windows → CodeIntegrity → Operational에서 자세히 볼 수 있습니다.",
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 4) 포트와 로그
// ---------------------------------------------------------------------------
section(`${isWindows ? 4 : 3}. 포트와 최근 로그`);

function portFree(host, port) {
  return new Promise((done) => {
    const server = net.createServer();
    server.once("error", (error) => done(error.code === "EADDRINUSE" || error.code === "EACCES" ? error.code : true));
    server.once("listening", () => server.close(() => done(true)));
    server.listen(port, host);
  });
}
const llamaHost = runtime.host ?? "127.0.0.1";
const ports = [
  ["앱(웹 화면)", "127.0.0.1", Number(process.env.PORT ?? 3000)],
  ["채팅 llama-server", llamaHost, runtime.port ?? 8081],
  ["임베딩 llama-server", llamaHost, embedding.port ?? 8082],
  ...(completion.enabled ? [["자동완성 llama-server", llamaHost, completion.port ?? 8083]] : []),
];
for (const [name, host, port] of ports) {
  const result = await portFree(host, port);
  if (result === true) report("ok", `${name} 포트 ${port} 비어 있음`);
  else
    report(
      "warn",
      `${name} 포트 ${port}가 이미 사용 중 (${result})`,
      "앱이 실행 중이면 정상입니다. 앱을 끈 상태인데도 사용 중이면 다른 프로그램이나 남은 llama-server가 차지한 것입니다.",
      `PowerShell: Get-Process -Id (Get-NetTCPConnection -LocalPort ${port}).OwningProcess 로 확인 후 종료하거나, config/agent.config.jsonc에서 포트를 바꾸세요.`,
    );
}

// 최근 llama-server 로그의 오류 줄
const logFiles = exists(logsDir) ? fs.readdirSync(logsDir).filter((f) => /^llama.*\.log$/i.test(f)) : [];
const latestByKind = new Map();
for (const file of logFiles.sort()) latestByKind.set(file.replace(/-\d{4}-\d{2}-\d{2}\.log$/i, ""), file);
if (latestByKind.size === 0) report("info", "llama-server 로그 없음 (아직 한 번도 실행되지 않음)");
for (const file of latestByKind.values()) {
  const lines = fs.readFileSync(path.join(logsDir, file), "utf8").split(/\r?\n/);
  const errors = lines.filter((l) => /\b(error|failed|exception|abort)\b|오류|실패|차단/i.test(l)).slice(-6);
  if (errors.length === 0) report("ok", `로그 ${file}: 오류 줄 없음`);
  else report("warn", `로그 ${file}: 최근 오류 줄`, errors.map((l) => l.slice(0, 240)).join("\n"), "위 내용이 실패 원인입니다. 메시지에 맞게 조치하세요 (메모리 부족이면 더 작은 모델·컨텍스트로, 파일 없음이면 경로 확인).");
}

// ---------------------------------------------------------------------------
// 5) 브라우저 (이 PC)
// ---------------------------------------------------------------------------
if (isWindows) {
  section("5. 브라우저 (이 PC)");
  const browsers = [
    ["Edge", "HKCU\\Software\\Microsoft\\Edge\\BLBeacon"],
    ["Chrome", "HKCU\\Software\\Google\\Chrome\\BLBeacon"],
  ];
  let found = false;
  for (const [name, key] of browsers) {
    const version = regValue(key, "version");
    if (!version) continue;
    found = true;
    const major = Number.parseInt(version, 10);
    if (major >= 111) report("ok", `${name} ${version}`);
    else
      report(
        "fail",
        `${name} ${version}: Tailwind CSS v4 화면은 111 이상이 필요합니다 (낮으면 스타일 없는 화면이 됨)`,
        undefined,
        "최신 Edge·Chrome 오프라인 설치 파일을 반입해 업데이트하세요.",
      );
  }
  if (!found) report("info", "Edge·Chrome 버전을 확인하지 못했습니다");
  report("info", "다른 PC에서 접속한다면 그 PC의 브라우저도 Chrome·Edge 111 / Firefox 128 / Safari 16.4 이상이어야 합니다");
}

// ---------------------------------------------------------------------------
// 요약
// ---------------------------------------------------------------------------
section("요약과 해결 방법");
const problems = results.filter((r) => r.level === "fail" || r.level === "warn");
const fails = results.filter((r) => r.level === "fail").length;
const warns = results.filter((r) => r.level === "warn").length;
if (problems.length === 0) {
  console.log("문제를 찾지 못했습니다.");
  console.log(layout === "dev" ? "실행: npm run dev  (운영: npm run build 후 npm start)" : "실행: start.bat");
} else {
  console.log(`실패 ${fails}건, 주의 ${warns}건\n`);
  let n = 0;
  for (const p of problems) {
    n += 1;
    console.log(`${n}. ${LABEL[p.level]} ${p.title}`);
    if (p.fix) console.log(`   → ${p.fix}`);
  }
  const fixable = results.some((r) => /인터넷에서 받은 파일" 표시가 붙은|\.next 개발 캐시/.test(r.title) && r.level !== "ok");
  if (!FIX && fixable) console.log("\n자동 수정 가능한 항목이 있습니다: npm run diagnose -- --fix  (패키지: diagnose.bat --fix)");
}
console.log(`\n점검 환경: ${os.type()} ${os.release()}, CPU ${os.cpus()[0]?.model ?? "?"} ×${os.cpus().length}, RAM ${(os.totalmem() / 1024 ** 3).toFixed(1)} GB`);
process.exitCode = fails > 0 ? 1 : 0;
