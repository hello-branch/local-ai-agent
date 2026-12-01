/**
 * 플러그인 공용 입출력 도우미 (plugin-io.mjs)
 * =============================================================================
 * ※ 플러그인은 폴더 단위로 무결성 해시를 계산하므로, 다른 플러그인 폴더의 파일을 불러오지 않고
 *   각 플러그인 폴더에 같은 파일을 복사해 쓴다. 고치면 세 플러그인(doc-compare, xlsx-export,
 *   chart-image)에 똑같이 반영하고 관리 화면에서 다시 승인해야 한다.
 *
 * 제공 기능
 *   - readInput()          : 표준입력 JSON 한 줄 읽기
 *   - resolveInWorkspace() : 모델이 준 경로를 작업 폴더(LAA_WORKSPACE) 안의 절대 경로로 (밖이면 오류)
 *   - prepareOutput()      : 저장할 파일 경로 결정 (확장자 확인, 덮어쓰기 방지, 상위 폴더 생성)
 *   - readTextFile()       : 텍스트 파일 읽기 (UTF-8 / BOM / EUC-KR 자동 판별)
 *   - loadAppModule()      : 앱의 라이브러리(exceljs 등)를 LAA_NODE_MODULES에서 불러오기
 *   - runPlugin()          : 실행 래퍼 (오류 → 표준오류 + 종료 코드 1)
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** 모델에게 그대로 전달되는 오류 (사용법 안내를 담는다) */
export class PluginError extends Error {}

/** 표준입력 전체를 읽어 JSON으로 */
export async function readInput() {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += chunk;
  if (!data.trim()) return {};
  try {
    return JSON.parse(data);
  } catch {
    throw new PluginError("입력이 올바른 JSON이 아닙니다.");
  }
}

/** 작업 폴더 절대 경로 (경로 제한의 최상위) */
export function workspaceRoot() {
  const root = process.env.LAA_WORKSPACE;
  if (!root) throw new PluginError("작업 폴더(LAA_WORKSPACE)가 지정되지 않았습니다. Agent를 통해 실행하세요.");
  return path.resolve(root);
}

function isInside(root, child) {
  const relative = path.relative(root, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** 존재하는 가장 가까운 상위 경로의 실제 경로(링크 해석) + 나머지 경로 */
function realpathOfExistingAncestor(target) {
  let current = target;
  const rest = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    rest.unshift(path.basename(current));
    current = parent;
  }
  const real = fs.existsSync(current) ? fs.realpathSync.native(current) : current;
  return path.join(real, ...rest);
}

/**
 * 모델이 준 경로 → 작업 폴더 안의 절대 경로
 * 상위 이동(..), 절대 경로, 링크·정션을 통한 탈출을 모두 거부한다. (앱의 path-guard와 같은 규칙)
 */
export function resolveInWorkspace(userPath, label = "입력") {
  if (typeof userPath !== "string" || !userPath.trim()) throw new PluginError(`${label} 경로를 입력하세요.`);
  const root = workspaceRoot();
  const cleaned = userPath.trim().replace(/^[/\\]+/, "") || ".";
  const candidate = path.resolve(root, cleaned);
  if (!isInside(root, candidate)) throw new PluginError(`작업 폴더 밖의 경로는 사용할 수 없습니다(${label}): ${userPath}`);
  const realRoot = fs.existsSync(root) ? fs.realpathSync.native(root) : root;
  if (!isInside(realRoot, realpathOfExistingAncestor(candidate))) {
    throw new PluginError(`링크를 통해 작업 폴더 밖을 가리키는 경로입니다(${label}): ${userPath}`);
  }
  return candidate;
}

/** 절대 경로 → 작업 폴더 기준 상대 경로 (모델에게 보여 줄 때) */
export function displayPath(absolutePath) {
  const relative = path.relative(workspaceRoot(), absolutePath);
  return relative === "" ? "." : relative.split(path.sep).join("/");
}

/** 읽을 파일 확인 (존재·파일 여부·크기) */
export function resolveInputFile(userPath, label, maxBytes) {
  const absolute = resolveInWorkspace(userPath, label);
  let stat;
  try {
    stat = fs.statSync(absolute);
  } catch {
    throw new PluginError(`${label} 파일이 없습니다: ${userPath} (list_files로 경로를 확인하세요)`);
  }
  if (!stat.isFile()) throw new PluginError(`${label} 경로가 파일이 아닙니다: ${userPath}`);
  if (maxBytes && stat.size > maxBytes) {
    throw new PluginError(`${label} 파일이 너무 큽니다(${(stat.size / 1024 / 1024).toFixed(1)}MB, 최대 ${Math.round(maxBytes / 1024 / 1024)}MB).`);
  }
  return absolute;
}

/**
 * 저장할 파일 경로 결정
 *   - 확장자가 allowedExtensions에 없으면 defaultExtension을 붙인다.
 *   - 같은 이름의 파일이 있으면 overwrite가 아닌 한 "이름 (2).xlsx"처럼 새 이름을 쓴다.
 *   - 상위 폴더가 없으면 만든다(작업 폴더 안에서만).
 */
export function prepareOutput(userPath, { allowedExtensions, defaultExtension, overwrite = false }) {
  let target = resolveInWorkspace(userPath, "저장");
  const ext = path.extname(target).toLowerCase();
  if (!allowedExtensions.includes(ext)) target += defaultExtension;
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    throw new PluginError(`저장 경로가 폴더입니다. 파일 이름까지 지정하세요: ${userPath}`);
  }
  if (!overwrite && fs.existsSync(target)) {
    const { dir, name, ext: finalExt } = path.parse(target);
    for (let n = 2; n < 1000; n += 1) {
      const candidate = path.join(dir, `${name} (${n})${finalExt}`);
      if (!fs.existsSync(candidate)) {
        target = candidate;
        break;
      }
    }
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  return target;
}

/**
 * 바이트 → 문자열 (UTF-8 BOM / UTF-16 BOM / UTF-8 / EUC-KR(CP949) 순으로 판별)
 * 사내 문서는 EUC-KR로 저장된 CSV·TXT가 많아 UTF-8로 읽히지 않으면 EUC-KR로 다시 읽는다.
 */
export function decodeBytes(buffer) {
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return buffer.subarray(3).toString("utf8");
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder("utf-16le").decode(buffer.subarray(2));
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder("utf-16be").decode(buffer.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder("euc-kr").decode(buffer);
    } catch {
      return buffer.toString("utf8");
    }
  }
}

/** 텍스트 파일 읽기 */
export function readTextFile(absolutePath) {
  return decodeBytes(fs.readFileSync(absolutePath));
}

/**
 * 앱의 라이브러리 불러오기 (CommonJS·ESM 모두)
 *   1) 플러그인 위치에서 일반적인 방법으로 찾기 (개발 환경: 프로젝트 루트 node_modules)
 *   2) 앱이 알려 준 LAA_NODE_MODULES에서 찾기 (운영 환경: .next/standalone/node_modules)
 * @param name    패키지 이름 (예: "exceljs")
 * @param subpath ESM 진입 파일을 직접 지정할 때 (예: "pdfjs-dist/legacy/build/pdf.mjs")
 */
export async function loadAppModule(name, subpath) {
  const bases = [import.meta.url];
  if (process.env.LAA_NODE_MODULES) bases.push(pathToFileURL(path.join(process.env.LAA_NODE_MODULES, "_resolve.js")).href);
  let lastError = null;
  for (const base of bases) {
    try {
      const require = createRequire(base);
      const resolved = require.resolve(subpath ?? name);
      if (/\.mjs$/i.test(resolved)) return await import(pathToFileURL(resolved).href);
      return require(resolved);
    } catch (error) {
      lastError = error;
    }
  }
  throw new PluginError(
    `필요한 라이브러리(${name})를 찾을 수 없습니다. 앱 설치 상태를 관리자에게 확인하세요. (${lastError?.code ?? lastError?.message ?? "알 수 없음"})`,
  );
}

/** 긴 문자열 자르기 */
export function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** 실행 래퍼: 결과 문자열을 표준출력으로, 오류는 표준오류 + 종료 코드 1 */
export async function runPlugin(main) {
  try {
    const input = await readInput();
    const output = await main(input);
    process.stdout.write(`${output}\n`);
  } catch (error) {
    const message = error instanceof PluginError ? error.message : `처리 중 오류가 발생했습니다: ${error?.message ?? String(error)}`;
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
