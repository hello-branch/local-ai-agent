/**
 * 오프라인 배포·업데이트 패키지 만들기 (설계서 §15) – [Phase 4]
 * =============================================================================
 * 외부망 빌드 PC에서 실행한다:
 *   npm ci → npm run build → npm run package [-- 옵션]
 *
 * 옵션
 *   --out <폴더>        결과 폴더 (기본 dist)
 *   --node <폴더>       Portable Node.js 폴더(node.exe가 있는 폴더)를 패키지의 node/ 로 함께 넣는다
 *   --with-bin          bin/ (llama.cpp·Tesseract 등)을 함께 넣는다 (크기가 큼)
 *   --with-models       data/models/의 GGUF 파일을 함께 넣는다 (크기가 매우 큼)
 *   --zip               결과 폴더를 .zip으로도 압축한다 (Windows PowerShell Compress-Archive)
 *
 * 결과: dist/local-ai-agent-<버전>/
 *   manifest.json             버전·생성 시각·파일별 SHA-256 (반입 후 무결성 검사에 사용)
 *   manifest.sig              manifest.json의 Ed25519 서명 (환경변수 LAA_SIGNING_KEY=<개인키 PEM 경로>일 때만.
 *                             없으면 "서명 안 된 패키지" 경고. 키 만들기: npm run gen:signkey)
 *   THIRD_PARTY_LICENSES.txt  포함된 npm 패키지의 라이선스 목록 (보안·법무 검토용)
 *   start.bat / update.bat    폐쇄망 PC에서 실행·업데이트
 *   reset-admin.bat           관리자 비밀번호 초기화 (서버를 끈 뒤 실행)
 *   diagnose.bat              실행 환경 점검 (스타일 깨짐·llama-server 실행 실패 원인 진단, --fix로 자동 수정)
 *   .next/  scripts/  public/  package.json  README.md
 *   config.default/           기본 설정 (처음 설치할 때만 config/ 로 복사됨. 업데이트 시 기존 config/는 건드리지 않음)
 *   eval/  plugins/           평가 세트·예제 플러그인 (업데이트 시 없는 파일만 추가)
 *   data/README.md, bin/README.md
 *
 * 폐쇄망 PC
 *   - 새로 설치: 폴더를 원하는 위치(예: C:\ai\local-ai-agent)에 복사 → start.bat
 *   - 업데이트: 새 패키지 폴더에서  update.bat C:\ai\local-ai-agent
 *     (서버를 먼저 종료. 무결성 검사 → 기존 프로그램·DB 백업 → 교체. DB 스키마는 다음 실행 때 자동 마이그레이션)
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publicKeyFingerprint, signPackage } from "./sign-package.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// 인자
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const outRoot = path.resolve(projectRoot, option("--out") ?? "dist");
const nodeDir = option("--node");

function fail(message) {
  console.error(`[package] 오류: ${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 사전 확인
// ---------------------------------------------------------------------------
const standalone = path.join(projectRoot, ".next", "standalone");
if (!fs.existsSync(path.join(standalone, "server.js"))) fail("빌드 결과가 없습니다. 먼저 `npm run build`를 실행하세요.");
const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"));
const name = `local-ai-agent-${pkg.version}`;
const dest = path.join(outRoot, name);
if (nodeDir && !fs.existsSync(path.join(nodeDir, process.platform === "win32" ? "node.exe" : "node"))) {
  fail(`--node 폴더에 node 실행 파일이 없습니다: ${nodeDir}`);
}

console.log(`[package] ${name} 만드는 중 → ${dest}`);
fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });

/** 복사 (있을 때만) */
function copy(from, to, options = {}) {
  const source = path.join(projectRoot, from);
  if (!fs.existsSync(source)) return false;
  fs.cpSync(source, path.join(dest, to ?? from), { recursive: true, force: true, ...options });
  return true;
}

// ---------------------------------------------------------------------------
// 1) 프로그램
// ---------------------------------------------------------------------------
copy(".next/standalone");
copy(".next/static");
// standalone 안에도 정적 파일을 넣어 두면 첫 실행 때 복사 시간이 줄어든다.
copy(".next/static", ".next/standalone/.next/static");
copy("public");
copy("public", ".next/standalone/public");
copy("scripts", "scripts", { filter: (src) => !src.endsWith(".test.mjs") });
copy("package.json");
copy("README.md");

// ---------------------------------------------------------------------------
// 2) 설정·평가·플러그인·안내 문서
// ---------------------------------------------------------------------------
copy("config", "config.default");
// 서명 개인키가 실수로 config/에 들어가 함께 배포되는 사고를 막는다.
for (const file of fs.existsSync(path.join(dest, "config.default")) ? fs.readdirSync(path.join(dest, "config.default"), { recursive: true }) : []) {
  const full = path.join(dest, "config.default", String(file));
  if (fs.statSync(full).isFile() && fs.readFileSync(full, "utf8").includes("PRIVATE KEY-----")) {
    fail(`config/에 개인키로 보이는 파일이 있습니다: ${file} (패키지에 넣을 수 없습니다. 안전한 위치로 옮기세요)`);
  }
}
copy("eval");
copy("plugins");
for (const readme of ["data/README.md", "bin/README.md"]) copy(readme);

// ---------------------------------------------------------------------------
// 3) 선택: Node.js·바이너리·모델
// ---------------------------------------------------------------------------
if (nodeDir) {
  fs.cpSync(nodeDir, path.join(dest, "node"), { recursive: true });
  console.log(`[package] Portable Node.js 포함: ${nodeDir}`);
}
if (flag("--with-bin")) {
  copy("bin");
  console.log("[package] bin/ 포함");
}
if (flag("--with-models")) {
  const models = path.join(projectRoot, "data", "models");
  if (fs.existsSync(models)) {
    for (const file of fs.readdirSync(models, { recursive: true })) {
      const rel = String(file);
      if (/\.gguf$/i.test(rel)) copy(path.join("data", "models", rel));
    }
    console.log("[package] data/models/*.gguf 포함");
  }
}

// ---------------------------------------------------------------------------
// 4) 실행·업데이트 배치 파일
// ---------------------------------------------------------------------------
const nodeSelect = [
  'if exist "%~dp0node\\node.exe" (set "NODE=%~dp0node\\node.exe") else (set "NODE=node")',
  '"%NODE%" -e "process.exit(Number(process.versions.node.split(\'.\')[0])>=22?0:1)" || (echo Node.js 22.13 이상이 필요합니다. & pause & exit /b 1)',
];
fs.writeFileSync(
  path.join(dest, "start.bat"),
  [
    "@echo off",
    "rem 로컬 AI Agent 실행 (Phase 4 오프라인 패키지)",
    "chcp 65001 > nul",
    "setlocal",
    'cd /d "%~dp0"',
    "rem 처음 설치: 기본 설정을 config\\ 로 복사 (이미 있으면 건드리지 않음)",
    'if not exist "config\\agent.config.jsonc" xcopy /e /i /y "config.default" "config" > nul',
    ...nodeSelect,
    "set NEXT_TELEMETRY_DISABLED=1",
    '"%NODE%" scripts\\start-standalone.mjs',
    "",
  ].join("\r\n"),
);
fs.writeFileSync(
  path.join(dest, "update.bat"),
  [
    "@echo off",
    "rem 기존 설치 폴더를 이 패키지로 업데이트합니다.  사용법: update.bat C:\\ai\\local-ai-agent",
    "chcp 65001 > nul",
    "setlocal",
    'cd /d "%~dp0"',
    'if "%~1"=="" (echo 사용법: update.bat ^<기존 설치 폴더^> & exit /b 1)',
    ...nodeSelect,
    '"%NODE%" scripts\\apply-update.mjs --target "%~1" %2 %3',
    "pause",
    "",
  ].join("\r\n"),
);

fs.writeFileSync(
  path.join(dest, "reset-admin.bat"),
  [
    "@echo off",
    "rem 관리자 비밀번호 초기화 (비밀번호를 잊었을 때). 서버를 끈 뒤 실행하세요.",
    "chcp 65001 > nul",
    "setlocal",
    'cd /d "%~dp0"',
    ...nodeSelect,
    '"%NODE%" scripts\\reset-admin-password.mjs %*',
    "pause",
    "",
  ].join("\r\n"),
);

// 실행 환경 점검: Node 버전이 낮아도 그 사실을 보고하도록 버전 검사(nodeSelect 두 번째 줄)를 하지 않는다.
fs.writeFileSync(
  path.join(dest, "diagnose.bat"),
  [
    "@echo off",
    "rem 실행 환경 점검 (화면 스타일 깨짐, llama-server 실행 실패 등).  자동 수정: diagnose.bat --fix",
    "chcp 65001 > nul",
    "setlocal",
    'cd /d "%~dp0"',
    nodeSelect[0],
    '"%NODE%" -v > nul 2>&1 || (echo Node.js를 찾을 수 없습니다. node 폴더를 넣거나 Node.js 22.13 이상을 설치하세요. & pause & exit /b 1)',
    '"%NODE%" scripts\\diagnose.mjs %*',
    "pause",
    "",
  ].join("\r\n"),
);

// ---------------------------------------------------------------------------
// 5) 의존성 라이선스 목록
// ---------------------------------------------------------------------------
/** standalone에 포함된 node_modules의 package.json을 모두 찾는다(중첩 포함). */
function collectPackages(modulesDir, found = new Map()) {
  if (!fs.existsSync(modulesDir)) return found;
  for (const entry of fs.readdirSync(modulesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dirs = entry.name.startsWith("@")
      ? fs.readdirSync(path.join(modulesDir, entry.name), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(modulesDir, entry.name, d.name))
      : [path.join(modulesDir, entry.name)];
    for (const dir of dirs) {
      const manifest = path.join(dir, "package.json");
      if (fs.existsSync(manifest)) {
        try {
          const info = JSON.parse(fs.readFileSync(manifest, "utf8"));
          if (info.name && info.version) {
            const license = typeof info.license === "string" ? info.license : info.license?.type ?? (Array.isArray(info.licenses) ? info.licenses.map((l) => l.type).join(" OR ") : "UNKNOWN");
            found.set(`${info.name}@${info.version}`, { name: info.name, version: info.version, license });
          }
        } catch {
          // 손상된 package.json은 건너뛴다.
        }
      }
      collectPackages(path.join(dir, "node_modules"), found);
    }
  }
  return found;
}
const packages = [...collectPackages(path.join(dest, ".next", "standalone", "node_modules")).values()].sort((a, b) => a.name.localeCompare(b.name));
const byLicense = new Map();
for (const p of packages) byLicense.set(p.license, [...(byLicense.get(p.license) ?? []), p]);
/**
 * 검토가 필요한 라이선스 (전염성 copyleft·알 수 없음)
 * - "MIT OR GPL-3.0"처럼 허용 라이선스를 고를 수 있는 이중 라이선스는 제외한다.
 * - LGPL(동적 링크 라이브러리, 예: sharp의 libvips)은 별도 검토 없이 목록에만 남긴다.
 */
const PERMISSIVE = /^(MIT|ISC|BSD-[23]-Clause|Apache-2\.0|0BSD|Unlicense|BlueOak-1\.0\.0|CC0-1\.0|Zlib)$/i;
const hasPermissiveChoice = (license) =>
  /\bOR\b/i.test(license) && license.replace(/[()]/g, "").split(/\s+OR\s+/i).some((choice) => PERMISSIVE.test(choice.trim()));
const needsReview = packages.filter(
  (p) => /GPL|AGPL|SSPL|UNKNOWN|UNLICENSED/i.test(p.license) && !/LGPL/i.test(p.license) && !hasPermissiveChoice(p.license),
);
const licenseText = [
  `로컬 AI Agent ${pkg.version} – 포함된 npm 패키지 라이선스 목록`,
  `생성: ${new Date().toISOString()} / 패키지 수: ${packages.length}`,
  "",
  needsReview.length > 0 ? `[검토 필요] ${needsReview.map((p) => `${p.name}@${p.version}(${p.license})`).join(", ")}` : "[검토 필요] 없음",
  "",
  ...[...byLicense.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .flatMap(([license, list]) => [`== ${license} (${list.length}) ==`, ...list.map((p) => `  ${p.name}@${p.version}`), ""]),
  "※ 모델(GGUF)·llama.cpp·Tesseract의 라이선스는 bin/README.md, config/models.jsonc의 license 항목을 참고하세요.",
  "",
].join("\n");
fs.writeFileSync(path.join(dest, "THIRD_PARTY_LICENSES.txt"), licenseText);
if (needsReview.length > 0) console.warn(`[package] 라이선스 검토 필요: ${needsReview.length}개 (THIRD_PARTY_LICENSES.txt 참고)`);

// ---------------------------------------------------------------------------
// 6) 무결성 매니페스트 (파일별 SHA-256)
// ---------------------------------------------------------------------------
const files = {};
let totalBytes = 0;
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile()) {
      const rel = path.relative(dest, full).replace(/\\/g, "/");
      // manifest 자신과 서명 파일은 목록에 넣지 않는다(서명은 manifest를 만든 뒤에 생김).
      if (rel === "manifest.json" || rel === "manifest.sig") continue;
      const data = fs.readFileSync(full);
      totalBytes += data.length;
      files[rel] = { sha256: createHash("sha256").update(data).digest("hex"), size: data.length };
    }
  }
}
walk(dest);
const manifest = {
  name: "local-ai-agent",
  version: pkg.version,
  createdAt: new Date().toISOString(),
  node: pkg.engines?.node ?? ">=22.13",
  includes: { node: Boolean(nodeDir), bin: flag("--with-bin"), models: flag("--with-models") },
  fileCount: Object.keys(files).length,
  totalBytes,
  files,
};
fs.writeFileSync(path.join(dest, "manifest.json"), JSON.stringify(manifest, null, 1));
// 매니페스트 자체의 해시: 반입 매체와 별도 경로(메일·문서)로 전달해 위변조를 확인한다.
const manifestHash = createHash("sha256").update(fs.readFileSync(path.join(dest, "manifest.json"))).digest("hex");
fs.writeFileSync(path.join(outRoot, `${name}.manifest.sha256`), `${manifestHash}  ${name}/manifest.json\n`);

console.log(`[package] 파일 ${manifest.fileCount}개, ${(totalBytes / 1024 / 1024).toFixed(1)}MB`);
console.log(`[package] manifest.json SHA-256: ${manifestHash}`);
console.log(`[package] (반입 후 확인: node scripts/apply-update.mjs --verify-only)`);

// ---------------------------------------------------------------------------
// 6-1) 서명 (Ed25519, manifest.sig)
// ---------------------------------------------------------------------------
// 개인키 경로는 환경변수로만 받는다(명령 기록·배치 파일에 경로가 남지 않게, 그리고 패키지 안에 키가 섞이지 않게).
const signingKey = process.env.LAA_SIGNING_KEY;
if (signingKey) {
  const keyPath = path.resolve(signingKey);
  if (keyPath.startsWith(dest + path.sep)) fail("개인키가 패키지 폴더 안에 있습니다. 패키지 밖의 안전한 위치에 두세요.");
  try {
    const { fingerprint } = signPackage(dest, keyPath);
    console.log(`[package] 서명 완료: manifest.sig (공개키 지문 ${fingerprint})`);
    // 함께 배포되는 공개키(config.default)가 서명 키와 짝이 맞는지 확인 – 어긋나면 새 설치본이 업데이트를 거부한다.
    const shippedKey = path.join(dest, "config.default", "update-public-key.pem");
    if (!fs.existsSync(shippedKey)) {
      console.warn("[package] 경고: config/update-public-key.pem이 없어 새 설치본은 서명을 검사하지 않습니다. (npm run gen:signkey)");
    } else if (publicKeyFingerprint(fs.readFileSync(shippedKey)) !== fingerprint) {
      console.warn("[package] 경고: config/update-public-key.pem이 서명에 쓴 개인키와 짝이 아닙니다. 공개키를 확인하세요.");
    }
  } catch (error) {
    fail(`서명 실패: ${error instanceof Error ? error.message : String(error)}`);
  }
} else {
  console.warn("[package] ================================================================");
  console.warn("[package] 경고: 서명하지 않은 패키지입니다 (LAA_SIGNING_KEY 미설정).");
  console.warn("[package]   공개키가 설치된 폐쇄망 PC는 이 패키지의 업데이트를 거부합니다.");
  console.warn("[package]   서명: LAA_SIGNING_KEY=<개인키 경로> npm run package");
  console.warn("[package]      또는 node scripts/sign-package.mjs <패키지 폴더> --key <개인키 경로>");
  console.warn("[package] ================================================================");
}

// ---------------------------------------------------------------------------
// 7) 선택: zip 압축
// ---------------------------------------------------------------------------
if (flag("--zip")) {
  const zip = path.join(outRoot, `${name}.zip`);
  fs.rmSync(zip, { force: true });
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-Command", `Compress-Archive -Path '${dest.replace(/'/g, "''")}' -DestinationPath '${zip.replace(/'/g, "''")}'`],
    { stdio: "inherit" },
  );
  if (result.status !== 0) fail("zip 압축에 실패했습니다. 폴더를 그대로 반입하거나 다른 압축 도구를 쓰세요.");
  console.log(`[package] 압축 완료: ${zip}`);
}
console.log("[package] 완료");
