/**
 * 운영 서버 (standalone 빌드 + 접속 IP 검사) – [Phase 3]
 * =============================================================================
 * Next.js standalone의 기본 server.js 대신 이 서버로 앱을 실행한다. (scripts/start-standalone.mjs가 호출)
 *
 * 하는 일
 *   1) 바인딩 주소 결정
 *        network.bindHost = auto → 단일 사용자 모드 127.0.0.1(이 PC만) / 다중 사용자 모드 0.0.0.0(사내망)
 *        ※ 단일 사용자 모드는 로그인이 없어 접속하는 누구나 관리자다. 그래서 단일 모드인데
 *          바인딩 주소가 루프백(127.0.0.1, ::1, localhost)이 아니면 시작을 거부한다.
 *          정말 필요하면(예: 방화벽으로 막힌 실습 PC) 환경변수 LAA_ALLOW_SINGLE_REMOTE=1로 강제할 수 있고,
 *          이때도 큰 경고를 출력한다. 사내망에 열려면 mode를 "multi"로 바꾸는 것이 올바른 방법이다.
 *   2) 접속 IP 허용 목록 검사 (설계서 §6.2 HTTP 운영 보완책)
 *        이 PC(127.0.0.1, ::1)는 항상 허용, 그 밖에는 network.allowedIps(IPv4, IPv4 CIDR, IPv6)만 허용
 *        → Windows 방화벽 규칙(scripts/setup-firewall.ps1)과 함께 이중으로 막는다.
 *   3) 접속자 IP를 "x-laa-client-ip" 헤더에 넣어 앱에 전달
 *        Next.js Route Handler는 소켓 주소를 알 수 없기 때문이다.
 *        클라이언트가 같은 이름의 헤더를 보내도 여기서 항상 덮어쓰므로 위조할 수 없다.
 *        (세션 IP 고정, 로그인 감사, 최초 관리자 설정의 "이 PC에서만" 판단에 쓰인다)
 *
 * 폐쇄망 반입본에는 프로젝트 node_modules가 없으므로, 이 스크립트는 Node 기본 모듈과
 * .next/standalone/node_modules 안의 next만 사용한다. (JSONC는 직접 해석)
 */
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appRoot = process.env.LAA_APP_ROOT ?? projectRoot;
const standaloneDir = path.join(projectRoot, ".next", "standalone");

// -----------------------------------------------------------------------------
// 설정 읽기 (JSONC: 주석·마지막 쉼표 허용)
// -----------------------------------------------------------------------------

/** 문자열 밖의 // 주석, /* *\/ 주석, 닫는 괄호 앞 쉼표를 제거한다. */
function stripJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function readConfig() {
  const file = path.resolve(appRoot, process.env.LAA_CONFIG_PATH ?? "config/agent.config.jsonc");
  try {
    return JSON.parse(stripJsonc(fs.readFileSync(file, "utf8")));
  } catch (error) {
    console.error(`[server] 설정 파일을 읽지 못했습니다(${file}): ${error.message} → 단일 사용자 기본값으로 시작합니다.`);
    return {};
  }
}

const config = readConfig();
const mode = config.mode === "multi" ? "multi" : "single";
const bindHost = config.network?.bindHost ?? "auto";
const allowedIps = Array.isArray(config.network?.allowedIps) ? config.network.allowedIps : [];
const host = process.env.HOSTNAME ?? (bindHost === "auto" ? (mode === "multi" ? "0.0.0.0" : "127.0.0.1") : bindHost);
const port = Number(process.env.PORT ?? 3000);

/** 바인딩 주소가 이 PC 전용(루프백)인지 */
function isLoopbackHost(value) {
  const h = String(value).trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || h === "::ffff:127.0.0.1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

// 단일 사용자 모드(로그인 없음)를 다른 PC에서 접속할 수 있게 여는 것은 위험하다 → 기본 거부
if (mode === "single" && !isLoopbackHost(host)) {
  const banner = [
    "=".repeat(72),
    `[server] 경고: 단일 사용자 모드는 로그인이 없습니다. 바인딩 주소 ${host}로 열면`,
    "[server]       이 주소에 접속하는 누구나 관리자 권한을 갖습니다.",
    "[server]       사내망에 열려면 config의 mode를 \"multi\"로 바꾸세요.",
    "=".repeat(72),
  ].join("\n");
  if (process.env.LAA_ALLOW_SINGLE_REMOTE === "1") {
    console.warn(banner);
    console.warn("[server] LAA_ALLOW_SINGLE_REMOTE=1 이 설정되어 있어 그대로 시작합니다.");
  } else {
    console.error(banner);
    console.error("[server] 시작을 중단합니다. (정말 필요하면 환경변수 LAA_ALLOW_SINGLE_REMOTE=1)");
    process.exit(1);
  }
}

// -----------------------------------------------------------------------------
// IP 허용 목록
// -----------------------------------------------------------------------------

/** IPv4-mapped IPv6(::ffff:1.2.3.4) → IPv4 */
function normalizeIp(ip) {
  if (!ip) return "";
  return ip.startsWith("::ffff:") && net.isIPv4(ip.slice(7)) ? ip.slice(7) : ip;
}

const ipv4ToInt = (ip) => ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;

/** ip가 규칙(주소 또는 IPv4 CIDR)과 일치하는지 */
function matches(ip, rule) {
  if (rule.includes("/")) {
    const [base, bitsText] = rule.split("/");
    const bits = Number(bitsText);
    if (!net.isIPv4(base) || !net.isIPv4(ip) || !(bits >= 0 && bits <= 32)) return false;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
  }
  return normalizeIp(rule) === ip;
}

function isAllowed(ip) {
  if (ip === "127.0.0.1" || ip === "::1") return true;
  return allowedIps.some((rule) => matches(ip, String(rule).trim()));
}

// -----------------------------------------------------------------------------
// Next.js 앱 시작
// -----------------------------------------------------------------------------

/** standalone/server.js에 빌드 시점 설정(nextConfig)이 JSON으로 들어 있다. 그대로 재사용한다. */
function readStandaloneConfig() {
  const source = fs.readFileSync(path.join(standaloneDir, "server.js"), "utf8");
  const match = /const nextConfig = (\{.*\})\r?\n/.exec(source);
  if (!match) throw new Error("standalone/server.js에서 nextConfig를 찾지 못했습니다. npm run build를 다시 실행하세요.");
  return JSON.parse(match[1]);
}

const nextConfig = readStandaloneConfig();
process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig);
process.env.NODE_ENV = "production";
process.chdir(standaloneDir);

const require = createRequire(path.join(standaloneDir, "server.js"));
const next = require("next");
const app = next({ dev: false, dir: standaloneDir, hostname: host, port, conf: nextConfig });
const handle = app.getRequestHandler();

await app.prepare();

const server = http.createServer((req, res) => {
  const ip = normalizeIp(req.socket.remoteAddress);
  if (!isAllowed(ip)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`접속이 허용되지 않은 주소입니다(${ip}). 관리자에게 network.allowedIps 등록을 요청하세요.`);
    return;
  }
  // 앱에 전달하는 접속자 IP (클라이언트 값을 항상 덮어씀)
  req.headers["x-laa-client-ip"] = ip;
  void handle(req, res);
});

server.listen(port, host, () => {
  console.log(`[server] ${mode === "multi" ? "다중 사용자" : "단일 사용자"} 모드 · http://${host}:${port}`);
  if (mode === "multi" && host !== "127.0.0.1") {
    console.log(`[server] 허용 IP: 이 PC + ${allowedIps.length > 0 ? allowedIps.join(", ") : "(없음 – network.allowedIps 설정 필요)"}`);
  }
});

// 종료 신호 → 앱이 llama-server 등 자식 프로세스를 정리하도록 정상 종료
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    process.exit(0);
  });
}
