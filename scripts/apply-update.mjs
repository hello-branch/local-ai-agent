/**
 * 오프라인 업데이트 적용 / 무결성 검사 / 되돌리기 (설계서 §15-7) – [Phase 4]
 * =============================================================================
 * 새 패키지 폴더 안에서 실행한다(update.bat이 대신 호출).
 *
 *   node scripts/apply-update.mjs --verify-only
 *       이 패키지의 파일이 manifest.json과 같은지(반입 중 손상·변조 여부)만 검사
 *
 *   node scripts/apply-update.mjs --target C:\ai\local-ai-agent [--dry-run] [--allow-downgrade]
 *       ① 패키지 무결성 검사 (하나라도 다르면 중단)
 *       ② 대상 폴더 확인: 로컬 AI Agent 설치 폴더인지, 서버가 꺼져 있는지(포트 연결 시도)
 *       ③ 버전 확인: 같은 버전 이하로는 --allow-downgrade 없이 진행하지 않음
 *       ④ 백업: <대상>/backups/update-<이전버전>-<시각>/ 에 프로그램 파일과 DB 파일 복사
 *               (패키지에 bin이 있으면 bin도 백업. 업데이트 전에 없던 항목 목록은 backup-info.json의 createdEntries)
 *       ⑤ 교체: 프로그램(.next, scripts, public, package.json, 배치 파일, config.default, node/)
 *               추가만: eval/, plugins/, data/models (이미 있는 파일은 덮어쓰지 않음 – 사용자가 고친 내용 보존)
 *               유지  : config/ (없으면 config.default에서 새로 만듦), data/, logs
 *               bin/ : 패키지에 들어 있으면 교체 (llama.cpp 업그레이드)
 *               새 파일을 설치 폴더 안 임시 폴더에 모두 준비한 뒤 항목별로 이름 바꾸기로 교체한다.
 *               교체 중 실패하면(파일 잠금·디스크 부족 등) ④의 백업으로 자동으로 되돌리고 오류로 끝낸다.
 *       ⑥ DB 스키마는 다음 실행 때 자동 마이그레이션된다(실행 직전 DB를 한 번 더 자동 백업).
 *
 *   node scripts/apply-update.mjs --target <설치 폴더> --rollback <백업 폴더>
 *       ④에서 만든 백업으로 프로그램(백업했으면 bin 포함)과 DB를 되돌린다(서버를 끈 상태에서).
 *       업데이트 때 새로 생긴 항목(node/, manifest.sig 등)은 지운다. createdEntries가 없는 이전 형식 백업은 지우지 않는다.
 *
 *   node <설치 폴더>\scripts\apply-update.mjs --package <새 패키지 폴더> --target <설치 폴더>
 *       (권장) 이미 설치된 검증 스크립트로 새 패키지를 검사·적용한다. 아래 "서명 검사" 참고.
 *
 * 복사 원칙: manifest.json에 적힌 파일만 복사한다.
 *   패키지 폴더에 manifest에 없는 파일이 끼어 있으면(반입 중 추가·변조) 복사하지 않고 목록만 알린다.
 *   복사할 때 파일 내용을 한 번 더 해시와 비교해, 검사 후 바뀐 파일이 들어가지 않게 한다.
 *
 * 서명 검사 (Ed25519, manifest.sig)
 *   - 대상 설치 폴더에 config/update-public-key.pem이 "설치되어 있으면" manifest.sig가 반드시 있어야 하고
 *     그 공개키로 manifest.json 바이트에 대한 서명이 맞아야 한다. 아니면 아무것도 복사하기 전에 중단한다.
 *     (우회 옵션은 두지 않는다 – 우회가 있으면 공격자도 그 옵션을 쓰라고 안내할 수 있기 때문)
 *   - 공개키가 설치되어 있지 않으면 경고만 하고 진행한다(이전 버전 설치본과의 호환).
 *   - 공개키는 항상 "설치 폴더"의 것을 쓴다. 패키지 안의 공개키(config.default/)는 패키지와 함께 바뀔 수 있어 믿지 않는다.
 *   - 남은 한계: 이 스크립트 자체가 패키지에 들어 있다. 패키지째 바꿔치기되면 검사 코드도 바뀔 수 있으므로,
 *     설치된 쪽 스크립트를 --package로 실행하는 방법을 권장한다(README 참고).
 */
import { createHash, createPublicKey, KeyObject, verify } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};

// --package가 있으면 그 폴더를 새 패키지로 본다(설치된 스크립트로 새 패키지를 검사할 때). 없으면 이 스크립트가 든 패키지.
const packageRoot = option("--package")
  ? path.resolve(option("--package"))
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 설치 폴더에 있는 업데이트 서명 공개키 (설치본과 함께 배포됨 – 패키지 안의 것은 쓰지 않음) */
const PUBLIC_KEY_REL = path.join("config", "update-public-key.pem");
const SIGNATURE_FILE = "manifest.sig";

function fail(message) {
  console.error(`[update] 오류: ${message}`);
  process.exit(1);
}
const log = (message) => console.log(`[update] ${message}`);

/** 프로그램 파일(교체 대상) – 백업·되돌리기도 이 목록 기준 */
const PROGRAM_ENTRIES = [".next", "scripts", "public", "package.json", "README.md", "start.bat", "update.bat", "reset-admin.bat", "diagnose.bat", "config.default", "manifest.json", SIGNATURE_FILE, "THIRD_PARTY_LICENSES.txt", "node"];
/** manifest에 목록이 없고 파일 그대로 복사하는 항목 (manifest 자신과 그 서명) */
const MANIFEST_ENTRIES = new Set(["manifest.json", SIGNATURE_FILE]);
/** 없는 파일만 추가하는 폴더 */
const ADD_ONLY_ENTRIES = ["eval", "plugins", "data/models", "data/README.md", "bin/README.md"];

// ---------------------------------------------------------------------------
// 무결성 검사
// ---------------------------------------------------------------------------
/** manifest에 적힌 상대 경로('/' 구분) → 정보 */
let manifestFiles = new Map();
/** 검사를 통과한 manifest.json 바이트 (설치 폴더에는 디스크에서 다시 읽지 않고 이 바이트를 쓴다) */
let verifiedManifestBytes = null;

/** 공개키 지문 (DER(SPKI)의 SHA-256 – gen-signing-key·sign-package와 같은 방식) */
function publicKeyFingerprint(key) {
  // 이미 공개키 KeyObject면 그대로 쓴다(createPublicKey는 공개키 KeyObject를 받지 않음).
  const publicKey = key instanceof KeyObject && key.type === "public" ? key : createPublicKey(key);
  return createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
}

/**
 * manifest 서명 검사. 설치된 공개키가 있으면 서명 필수, 없으면 경고 후 통과(이전 설치본 호환).
 * @param manifestBytes 검사·해석에 함께 쓰는 manifest.json 바이트 (한 번만 읽어 검사 후 바뀌는 틈을 없앤다)
 * @param installRoot 공개키를 찾을 설치 폴더 (없으면 서명 검사를 할 수 없음)
 */
function verifySignature(manifestBytes, installRoot) {
  const signaturePath = path.join(packageRoot, SIGNATURE_FILE);
  const hasSignature = fs.existsSync(signaturePath);
  const keyPath = installRoot ? path.join(installRoot, PUBLIC_KEY_REL) : null;

  if (!keyPath || !fs.existsSync(keyPath)) {
    const where = keyPath ?? "(설치 폴더 미지정 – --target을 주면 설치된 공개키로 검사)";
    console.warn("[update] ================================================================");
    console.warn(`[update] 경고: 설치된 업데이트 공개키가 없어 서명을 검사하지 않습니다: ${where}`);
    console.warn(`[update]   패키지 서명: ${hasSignature ? "있음(검사 안 함)" : "없음"}. manifest.json SHA-256을 빌드 PC 값과 직접 대조하세요.`);
    const shipped = path.join(packageRoot, "config.default", "update-public-key.pem");
    if (fs.existsSync(shipped)) {
      // 패키지 안의 공개키는 믿을 수 없으므로 자동 설치하지 않는다. 지문을 다른 경로로 대조한 뒤 직접 복사하게 안내한다.
      try {
        console.warn(`[update]   이 패키지의 공개키 지문: ${publicKeyFingerprint(fs.readFileSync(shipped))}`);
        console.warn("[update]   빌드 담당자에게 받은 지문과 같으면 config.default\\update-public-key.pem을 설치 폴더 config\\로 복사하세요.");
      } catch {
        console.warn("[update]   이 패키지의 공개키 파일을 읽을 수 없습니다.");
      }
    }
    console.warn("[update] ================================================================");
    return;
  }

  // 여기부터는 공개키가 설치되어 있음 → 서명이 없거나 틀리면 무조건 중단
  if (!hasSignature) fail(`서명 파일(${SIGNATURE_FILE})이 없습니다. 설치된 공개키(${keyPath})가 있어 서명 없는 패키지는 적용할 수 없습니다.`);
  let publicKey;
  try {
    publicKey = createPublicKey(fs.readFileSync(keyPath));
  } catch (error) {
    fail(`설치된 공개키를 읽을 수 없습니다(${keyPath}): ${error instanceof Error ? error.message : String(error)}`);
  }
  if (publicKey.asymmetricKeyType !== "ed25519") fail(`설치된 공개키가 Ed25519가 아닙니다(${publicKey.asymmetricKeyType}).`);
  const signatureText = fs.readFileSync(signaturePath, "utf8").trim();
  // base64 외 문자가 섞인 서명은 Buffer.from이 조용히 무시하므로 형식부터 확인한다.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signatureText)) fail(`서명 파일 형식이 올바르지 않습니다: ${SIGNATURE_FILE}`);
  const signature = Buffer.from(signatureText, "base64");
  let valid = false;
  try {
    valid = verify(null, manifestBytes, publicKey, signature);
  } catch {
    valid = false;
  }
  if (!valid) fail("서명 검사 실패: manifest.json이 서명과 다르거나 다른 키로 서명되었습니다. 이 패키지를 적용하지 마세요.");
  log(`서명 검사 통과 (공개키 지문 ${publicKeyFingerprint(publicKey)})`);
}

function verifyPackage(installRoot) {
  const manifestPath = path.join(packageRoot, "manifest.json");
  if (!fs.existsSync(manifestPath)) fail("manifest.json이 없습니다. 패키지 폴더에서 실행했는지 확인하세요.");
  const manifestBytes = fs.readFileSync(manifestPath);
  verifiedManifestBytes = manifestBytes;
  // 서명 먼저: 서명이 맞지 않으면 manifest 내용을 해석하지도 않는다.
  verifySignature(manifestBytes, installRoot);
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    fail("manifest.json을 해석할 수 없습니다.");
  }
  const problems = [];
  let checked = 0;
  manifestFiles = new Map(Object.entries(manifest.files ?? {}));
  for (const [rel, info] of manifestFiles) {
    const full = path.join(packageRoot, rel);
    if (!fs.existsSync(full)) {
      problems.push(`없음: ${rel}`);
      continue;
    }
    const data = fs.readFileSync(full);
    if (data.length !== info.size || createHash("sha256").update(data).digest("hex") !== info.sha256) problems.push(`다름: ${rel}`);
    checked += 1;
  }
  if (problems.length > 0) {
    console.error(problems.slice(0, 30).join("\n"));
    fail(`무결성 검사 실패 (${problems.length}건). 반입 매체를 다시 확인하세요.`);
  }
  const manifestHash = createHash("sha256").update(manifestBytes).digest("hex");
  log(`무결성 검사 통과: ${checked}개 파일 (버전 ${manifest.version})`);
  log(`manifest.json SHA-256: ${manifestHash}  ← 빌드 PC에서 받은 값과 같은지 확인하세요`);
  return manifest;
}

/** 서버가 실행 중인지 (포트 연결 시도) */
function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port, timeout: 1_000 });
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(false));
  });
}

/** 버전 비교 (1.2.10 > 1.2.9) */
function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

/** 패키지 안 entry(파일 또는 폴더) 아래에 있는 manifest 파일 목록 */
function listedUnder(entry) {
  return [...manifestFiles.keys()].filter((rel) => rel === entry || rel.startsWith(`${entry}/`));
}

/** 패키지 안 entry 아래에서 manifest에 없는 파일 (복사하지 않고 알리기만 함) */
function unlistedUnder(entry) {
  const root = path.join(packageRoot, entry);
  if (!fs.existsSync(root)) return [];
  const extras = [];
  const walk = (full) => {
    const stat = fs.lstatSync(full);
    const rel = path.relative(packageRoot, full).replace(/\\/g, "/");
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(full)) walk(path.join(full, name));
    } else if (rel !== "manifest.json" && !manifestFiles.has(rel)) {
      extras.push(rel);
    }
  };
  walk(root);
  return extras;
}

/**
 * manifest에 적힌 파일 1개를 복사한다. 읽은 내용을 다시 해시와 비교한 뒤 그 내용을 그대로 쓴다.
 * (검사 후 복사 전에 파일이 바뀌는 경우까지 막음)
 * @param addOnly true면 대상에 이미 있는 파일은 건너뜀
 * @returns 복사했으면 true
 */
function copyVerified(rel, to, addOnly) {
  if (addOnly && fs.existsSync(to)) return false;
  const info = manifestFiles.get(rel);
  const data = fs.readFileSync(path.join(packageRoot, rel));
  if (!info || data.length !== info.size || createHash("sha256").update(data).digest("hex") !== info.sha256) {
    // 바로 끝내지 않고 던진다 – 교체 단계의 try/catch가 받아 설치 폴더를 이전 상태로 되돌린다.
    throw new Error(`복사 중 파일이 manifest와 다릅니다: ${rel} (패키지를 다시 반입하세요)`);
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, data);
  return true;
}

/** entry 아래 manifest 파일을 대상 폴더로 복사. 복사한 파일 수 */
function copyListed(entry, targetRoot, { addOnly = false, targetEntry = entry } = {}) {
  const extras = unlistedUnder(entry);
  if (extras.length > 0) {
    log(`건너뜀(manifest에 없음) ${entry}: ${extras.length}개 – ${extras.slice(0, 10).join(", ")}${extras.length > 10 ? " …" : ""}`);
  }
  let count = 0;
  for (const rel of listedUnder(entry)) {
    const suffix = rel === entry ? "" : rel.slice(entry.length + 1);
    const to = suffix ? path.join(targetRoot, targetEntry, ...suffix.split("/")) : path.join(targetRoot, targetEntry);
    if (copyVerified(rel, to, addOnly)) count += 1;
  }
  return count;
}

/** DB 파일 후보 (기본 위치 + WAL 파일) */
function databaseFiles(target) {
  const base = path.join(target, "data", "app.db");
  return [base, `${base}-wal`, `${base}-shm`].filter((f) => fs.existsSync(f));
}

/** 경로가 있는지 (깨진 링크도 있는 것으로 본다) */
function exists(full) {
  try {
    fs.lstatSync(full);
    return true;
  } catch {
    return false;
  }
}

const errorText = (error) => (error instanceof Error ? error.message : String(error));

/** child가 parent와 같거나 그 안에 있는지 (Windows는 대소문자 무시) */
function isInside(child, parent) {
  const norm = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 되돌릴 수 있는 항목: 프로그램 항목 + bin (bin은 패키지에 bin이 들어 있던 업데이트에서만 백업됨) */
const RESTORABLE_ENTRIES = [...PROGRAM_ENTRIES, "bin"];

/**
 * 백업 폴더(program/)의 내용으로 프로그램 항목을 되돌리고, 업데이트 때 새로 생긴 항목은 지운다.
 * 한 항목이 실패해도 나머지는 계속 되돌리고, 실패 목록을 돌려준다.
 * @param entries 되돌릴 항목 (RESTORABLE_ENTRIES 중)
 * @param createdEntries 업데이트 전에는 없던 항목 (지운다)
 */
function restoreProgram(backupDir, target, entries, createdEntries) {
  const problems = [];
  for (const entry of entries) {
    const saved = path.join(backupDir, "program", entry);
    const hasSaved = exists(saved);
    if (!hasSaved && !createdEntries.includes(entry)) continue;
    const live = path.join(target, entry);
    // update.bat이 설치 폴더의 node\node.exe로 실행했으면 그 폴더는 실행 중이라 지울 수 없다.
    if (isInside(process.execPath, live)) {
      problems.push(`${entry}: 지금 실행 중인 node가 이 안에 있어 바꿀 수 없습니다(다른 위치의 node로 다시 실행하세요)`);
      continue;
    }
    try {
      fs.rmSync(live, { recursive: true, force: true });
      if (hasSaved) fs.cpSync(saved, live, { recursive: true });
    } catch (error) {
      problems.push(`${entry}: ${errorText(error)}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// 실행
// ---------------------------------------------------------------------------
// 되돌리기는 설치 폴더 안의 스크립트로 실행하므로 패키지 무결성 검사를 하지 않는다.
const rollback = option("--rollback");
const targetArg = option("--target");
// 서명 검사에 설치 폴더의 공개키가 필요하므로 대상 폴더를 먼저 정한다(--verify-only에서도 --target을 주면 서명까지 검사).
const manifest = rollback ? null : verifyPackage(targetArg ? path.resolve(targetArg) : null);
if (flag("--verify-only")) process.exit(0);

if (!targetArg) fail("--target <기존 설치 폴더>를 지정하세요. (검사만 하려면 --verify-only)");
const target = path.resolve(targetArg);
if (target === packageRoot) fail("대상 폴더가 이 패키지 폴더와 같습니다. 기존 설치 폴더를 지정하세요.");
const dryRun = flag("--dry-run");

// 서버 실행 여부 (기본 포트 3000, 환경변수 PORT로 바꿀 수 있음)
const port = Number(process.env.PORT ?? 3000);
if (await isPortOpen(port)) fail(`포트 ${port}에서 서버가 실행 중입니다. 서버(start.bat 창)를 먼저 종료하세요.`);

// ---- 되돌리기 ----
if (rollback) {
  const backupDir = path.resolve(rollback);
  if (!fs.existsSync(path.join(backupDir, "backup-info.json"))) fail(`백업 폴더가 아닙니다(backup-info.json 없음): ${backupDir}`);
  const info = JSON.parse(fs.readFileSync(path.join(backupDir, "backup-info.json"), "utf8"));
  log(`되돌리기: ${info.fromVersion} 상태로 복원 (백업 ${info.createdAt})`);
  // 업데이트 전에는 없던 항목(node/, manifest.sig 등). 알려진 프로그램 항목 이름만 받아들인다(다른 경로를 지우지 않게).
  // 이전 버전이 만든 백업에는 이 목록이 없다 → 새로 생긴 항목은 지우지 않고 알리기만 한다.
  const createdEntries = Array.isArray(info.createdEntries) ? info.createdEntries.filter((entry) => RESTORABLE_ENTRIES.includes(entry)) : [];
  if (!Array.isArray(info.createdEntries)) log("이전 형식의 백업입니다: 업데이트 때 새로 생긴 항목은 지우지 않습니다.");
  else if (createdEntries.length > 0) log(`업데이트 때 새로 생긴 항목 지움: ${createdEntries.join(", ")}`);
  if (!dryRun) {
    const problems = restoreProgram(backupDir, target, RESTORABLE_ENTRIES, createdEntries);
    if (problems.length > 0) {
      console.error(problems.join("\n"));
      fail(`일부 항목을 되돌리지 못했습니다(${problems.length}건). 서버를 켜지 말고 원인(파일 잠금·백신 등)을 해결한 뒤 다시 실행하세요.`);
    }
    const savedDb = path.join(backupDir, "db");
    if (fs.existsSync(savedDb)) {
      // 지금 DB의 -wal/-shm이 남아 있으면 복원한 옛 DB에 새 WAL이 적용되어 DB가 깨질 수 있다.
      // → 현재 DB 파일 묶음(app.db, -wal, -shm)을 먼저 모두 지우고, 백업에 있는 묶음만 그대로 복원한다.
      for (const file of databaseFiles(target)) fs.rmSync(file, { force: true });
      fs.mkdirSync(path.join(target, "data"), { recursive: true });
      for (const file of fs.readdirSync(savedDb)) {
        fs.copyFileSync(path.join(savedDb, file), path.join(target, "data", file));
      }
    }
  }
  log(dryRun ? "(시험 실행 – 바뀐 파일 없음)" : "되돌리기 완료. start.bat으로 실행하세요.");
  process.exit(0);
}

if (!manifest) fail("패키지 정보를 읽지 못했습니다.");

// ---- 대상 확인 ----
const fresh = !fs.existsSync(target) || fs.readdirSync(target).length === 0;
let fromVersion = "(새 설치)";
if (!fresh) {
  const targetPkg = path.join(target, "package.json");
  if (!fs.existsSync(targetPkg)) fail(`로컬 AI Agent 설치 폴더가 아닌 것 같습니다(package.json 없음): ${target}`);
  const info = JSON.parse(fs.readFileSync(targetPkg, "utf8"));
  if (info.name !== "local-ai-agent") fail(`다른 프로그램 폴더입니다(package.json name=${info.name}).`);
  fromVersion = info.version;
  if (compareVersions(manifest.version, fromVersion) <= 0 && !flag("--allow-downgrade")) {
    fail(`설치된 버전(${fromVersion})이 패키지 버전(${manifest.version})과 같거나 더 높습니다. 그래도 진행하려면 --allow-downgrade`);
  }
}
log(`${fromVersion} → ${manifest.version} 업데이트${dryRun ? " (시험 실행)" : ""}: ${target}`);

// ---- 교체 계획 ----
// manifest에 적힌 파일이 있는 프로그램 항목만 교체한다. (manifest.json·서명 파일은 파일 그대로)
const includesBin = Boolean(manifest.includes?.bin) && fs.existsSync(path.join(packageRoot, "bin"));
const plan = PROGRAM_ENTRIES.filter((entry) => (MANIFEST_ENTRIES.has(entry) ? fs.existsSync(path.join(packageRoot, entry)) : listedUnder(entry).length > 0));
if (includesBin) plan.push("bin");
// 업데이트 전에는 없던 항목 – 되돌릴 때 지워야 이전 상태와 같아진다(node/, manifest.sig, reset-admin.bat 등).
const createdEntries = fresh ? [] : plan.filter((entry) => !exists(path.join(target, entry)));
const stamp = new Date().toISOString().replace(/[:.]/g, "-");

// ---- 백업 ----
let backupDir = null;
if (!fresh) {
  backupDir = path.join(target, "backups", `update-${fromVersion}-${stamp}`);
  log(`백업: ${backupDir}`);
  if (!dryRun) {
    try {
      fs.mkdirSync(path.join(backupDir, "program"), { recursive: true });
      // bin은 패키지가 bin을 바꿀 때만 백업한다(llama.cpp 교체 후 되돌릴 때 이전 실행 파일이 필요).
      for (const entry of includesBin ? RESTORABLE_ENTRIES : PROGRAM_ENTRIES) {
        const live = path.join(target, entry);
        if (fs.existsSync(live)) fs.cpSync(live, path.join(backupDir, "program", entry), { recursive: true });
      }
      // DB 본체와 -wal/-shm을 반드시 함께 백업한다(되돌릴 때 같은 묶음으로 복원).
      const dbFiles = databaseFiles(target);
      if (dbFiles.length > 0) {
        fs.mkdirSync(path.join(backupDir, "db"), { recursive: true });
        for (const file of dbFiles) fs.copyFileSync(file, path.join(backupDir, "db", path.basename(file)));
      }
      // backup-info.json은 마지막에 쓴다 – 이 파일이 있어야 완성된 백업으로 본다(--rollback 검사).
      fs.writeFileSync(
        path.join(backupDir, "backup-info.json"),
        JSON.stringify(
          { fromVersion, toVersion: manifest.version, createdAt: new Date().toISOString(), dbFiles: dbFiles.map((f) => path.basename(f)), includesBin, createdEntries },
          null,
          2,
        ),
      );
    } catch (error) {
      fail(`백업 실패: ${errorText(error)} – 설치 폴더는 바뀌지 않았습니다. 디스크 공간·권한을 확인한 뒤 다시 실행하세요.`);
    }
  }
}

// ---- 교체 ----
for (const entry of PROGRAM_ENTRIES) {
  if (plan.includes(entry)) continue;
  const extras = unlistedUnder(entry);
  if (extras.length > 0) log(`건너뜀(manifest에 없음) ${entry}: ${extras.length}개`);
}
if (dryRun) {
  for (const entry of plan) log(entry === "bin" ? "교체: bin (llama.cpp·Tesseract)" : `교체: ${entry}`);
  if (!fs.existsSync(path.join(target, "config", "agent.config.jsonc"))) log("설정 만들기: config.default → config");
  else log("설정 유지: config/ (새 항목은 기본값이 적용됩니다. config.default/와 비교해 필요한 항목을 옮기세요)");
} else {
  fs.mkdirSync(target, { recursive: true });
  // ① 준비: 새 파일을 모두 설치 폴더 안 임시 폴더(staging/new)에 먼저 복사한다(같은 디스크 → 이름 바꾸기로 교체 가능).
  //    이 단계에서 실패하면(검사 후 바뀐 파일, 디스크 부족 등) 설치 폴더는 전혀 바뀌지 않는다.
  // ② 교체: 항목마다 기존 것을 staging/old로 옮기고 새 것을 제자리로 옮긴다(거의 원자적).
  //    파일 잠금(백신·탐색기) 때문에 이름 바꾸기가 EPERM/EBUSY로 실패하면 지우고 복사하는 방식으로 대신한다.
  //    그래도 실패하면 방금 만든 백업으로 자동으로 되돌린다.
  const staging = path.join(target, `.update-staging-${stamp}`);
  const stagedNew = path.join(staging, "new");
  const stagedOld = path.join(staging, "old");
  /** 임시 폴더 정리 (실패해도 업데이트 결과에는 영향 없음 – 알리기만 함) */
  const cleanStaging = () => {
    try {
      fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      log(`임시 폴더를 지우지 못했습니다(직접 지워도 됩니다): ${staging} – ${errorText(error)}`);
    }
  };
  /** 교체를 시작한 항목 (자동 되돌리기 대상) */
  const touched = [];
  let phase = "prepare";
  try {
    fs.mkdirSync(stagedNew, { recursive: true });
    fs.mkdirSync(stagedOld, { recursive: true });
    for (const entry of plan) {
      // manifest.json은 검사한 바이트 그대로 쓴다(검사 후 디스크에서 바뀌었어도 영향 없음). 서명 파일은 기록용으로 함께 둔다.
      if (entry === "manifest.json") fs.writeFileSync(path.join(stagedNew, entry), verifiedManifestBytes);
      else if (MANIFEST_ENTRIES.has(entry)) fs.copyFileSync(path.join(packageRoot, entry), path.join(stagedNew, entry));
      else copyListed(entry, stagedNew);
    }

    phase = "swap";
    for (const entry of plan) {
      log(entry === "bin" ? "교체: bin (llama.cpp·Tesseract)" : `교체: ${entry}`);
      touched.push(entry);
      const live = path.join(target, entry);
      const staged = path.join(stagedNew, entry);
      if (entry === "bin") {
        // bin은 통째로 바꾸지 않고 패키지에 든 파일만 덮어쓴다(사용자가 따로 넣은 실행 파일 보존 – 이전과 같은 동작).
        fs.cpSync(staged, live, { recursive: true, force: true });
        continue;
      }
      if (exists(live)) {
        try {
          fs.renameSync(live, path.join(stagedOld, entry));
        } catch {
          fs.rmSync(live, { recursive: true, force: true });
        }
      }
      try {
        fs.renameSync(staged, live);
      } catch {
        fs.cpSync(staged, live, { recursive: true });
      }
    }
    // 서명 없는 패키지로 바꿀 때 예전 서명 파일이 남아 새 manifest와 어긋나지 않게 지운다.
    if (!plan.includes(SIGNATURE_FILE) && exists(path.join(target, SIGNATURE_FILE))) {
      touched.push(SIGNATURE_FILE);
      fs.rmSync(path.join(target, SIGNATURE_FILE), { force: true });
    }

    phase = "add";
    for (const entry of ADD_ONLY_ENTRIES) {
      const added = copyListed(entry, target, { addOnly: true });
      if (added > 0) log(`추가: ${entry} (${added}개 파일)`);
    }
    // 설정: 처음 설치일 때만 기본값으로 만든다. 기존 설정은 절대 덮어쓰지 않는다.
    if (!fs.existsSync(path.join(target, "config", "agent.config.jsonc"))) {
      log("설정 만들기: config.default → config");
      copyListed("config.default", target, { addOnly: true, targetEntry: "config" });
    } else {
      log("설정 유지: config/ (새 항목은 기본값이 적용됩니다. config.default/와 비교해 필요한 항목을 옮기세요)");
    }
  } catch (error) {
    console.error(`[update] 오류: 교체 중 실패: ${errorText(error)}`);
    if (phase === "prepare") {
      cleanStaging();
      fail("새 파일을 준비하는 중에 멈췄습니다. 설치 폴더는 바뀌지 않았습니다. 원인을 해결한 뒤 다시 실행하세요.");
    }
    if (!backupDir) fail(`새 설치 중에 멈췄습니다. 설치 폴더(${target})를 비우고 다시 실행하세요.`);
    log(`백업으로 자동 되돌리는 중: ${backupDir}`);
    const problems = restoreProgram(backupDir, target, touched, createdEntries);
    if (problems.length === 0) {
      cleanStaging();
      if (phase === "add") log("참고: eval/·plugins/ 등에 새로 추가된 일부 파일은 남아 있을 수 있습니다(기존 파일은 바뀌지 않음).");
      fail(`업데이트를 끝내지 못해 이전 상태(${fromVersion})로 되돌렸습니다. 원인(파일 잠금·백신·디스크 공간 등)을 해결한 뒤 다시 실행하세요.`);
    }
    console.error(problems.join("\n"));
    fail(
      `자동 되돌리기도 일부 실패했습니다. 서버를 켜지 말고 원인을 해결한 뒤 다음 명령으로 되돌리세요:\n` +
        `  node "${path.join(packageRoot, "scripts", "apply-update.mjs")}" --target "${target}" --rollback "${backupDir}"\n` +
        `  (교체 전 파일은 ${stagedOld}에도 남아 있습니다)`,
    );
  }
  cleanStaging();
}

log(dryRun ? "시험 실행 완료 – 바뀐 파일은 없습니다." : "업데이트 완료.");
if (!dryRun) {
  log("다음: start.bat으로 실행하세요. DB 스키마는 첫 실행 때 자동으로 바뀌며, 그 직전에 data/backups/에 DB가 한 번 더 백업됩니다.");
  if (backupDir) log(`문제가 있으면 되돌리기: node scripts\\apply-update.mjs --target "${target}" --rollback "${backupDir}"`);
}
