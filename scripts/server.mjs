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
 *   2) 접속 IP 허용 목록 검사 (설계서 §6.2 HTTP 운영 보완책) – scripts/lib/ip-access.mjs
 *        - 이 PC는 항상 허용: 루프백(127.0.0.1, ::1) + 이 PC 자신의 네트워크 주소(자동 등록, 1분마다 갱신)
 *        - 그 밖에는 설정 파일 network.allowedIps + 관리 → 접속 허용 화면에서 등록한 PC만 허용
 *          (두 목록은 몇 초마다 다시 읽으므로 서버를 다시 시작하지 않아도 반영된다)
 *        → Windows 방화벽 규칙(scripts/setup-firewall.ps1)과 함께 이중으로 막는다.
 *   2-1) 시작 시점의 mode를 환경변수 LAA_EFFECTIVE_MODE로 앱에 고정 전달 (실행 중 mode 변경은 재시작 후 적용)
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
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createIpAccess, normalizeIp, readDbAllowedClients } from "./lib/ip-access.mjs";
import { configFilePath, databaseFilePath, readJsoncFile } from "./lib/jsonc-config.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appRoot = process.env.LAA_APP_ROOT ?? projectRoot;
const standaloneDir = path.join(projectRoot, ".next", "standalone");

// -----------------------------------------------------------------------------
// 설정 읽기 (JSONC: 주석·마지막 쉼표 허용)
// -----------------------------------------------------------------------------

const configFile = configFilePath(appRoot);

function readConfig() {
  try {
    return readJsoncFile(configFile);
  } catch (error) {
    console.error(`[server] 설정 파일을 읽지 못했습니다(${configFile}): ${error.message} → 단일 사용자 기본값으로 시작합니다.`);
    return {};
  }
}

const config = readConfig();
const mode = config.mode === "multi" ? "multi" : "single";
const bindHost = config.network?.bindHost ?? "auto";
const host = process.env.HOSTNAME ?? (bindHost === "auto" ? (mode === "multi" ? "0.0.0.0" : "127.0.0.1") : bindHost);
const port = Number(process.env.PORT ?? 3000);

// 앱에 시작 시점의 mode를 고정 전달한다(ConfigService.pinnedMode).
// 바인딩 주소는 여기서 한 번 정해지는데 앱이 요청마다 설정 파일의 mode를 읽으면, 실행 중 multi → single로
// 바꿨을 때 0.0.0.0에 열린 채 "로그인 없이 관리자"가 되어 버린다. 바꾼 mode는 재시작해야 적용된다.
process.env.LAA_EFFECTIVE_MODE = mode;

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
// IP 허용 목록 (scripts/lib/ip-access.mjs)
// -----------------------------------------------------------------------------

/** 설정 파일의 network.allowedIps (파일이 잘못됐으면 이전 값 유지를 위해 예외를 그대로 던짐) */
function readFileAllowedIps() {
  const parsed = readJsoncFile(configFile);
  return Array.isArray(parsed.network?.allowedIps) ? parsed.network.allowedIps.map(String) : [];
}

const databaseFile = databaseFilePath(appRoot, config);
const ipAccess = createIpAccess({
  readFileRules: readFileAllowedIps,
  readDbRules: () => readDbAllowedClients(databaseFile),
});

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
  void ipAccess.isAllowed(ip).then(
    (allowed) => {
      if (!allowed) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`접속이 허용되지 않은 주소입니다(${ip}). 관리자에게 이 PC 주소를 [관리 → 접속 허용]에 등록해 달라고 요청하세요.`);
        return;
      }
      // 앱에 전달하는 접속자 IP (클라이언트 값을 항상 덮어씀)
      req.headers["x-laa-client-ip"] = ip;
      void handle(req, res);
    },
    (error) => {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`접속 허용 검사 중 오류가 발생했습니다: ${error.message}`);
    },
  );
});

server.listen(port, host, () => {
  console.log(`[server] ${mode === "multi" ? "다중 사용자" : "단일 사용자"} 모드 · http://${host}:${port}`);
  if (mode === "multi" && host !== "127.0.0.1") {
    void ipAccess.snapshot().then(({ local, rules }) => {
      console.log(`[server] 이 PC 주소(자동 허용): ${local.length > 0 ? local.join(", ") : "(없음)"}`);
      console.log(`[server] 허용 IP: ${rules.length > 0 ? rules.join(", ") : "(없음 – 관리 → 접속 허용에서 등록)"}`);
      for (const address of local.filter((a) => !a.includes(":"))) console.log(`[server] 다른 PC에서 접속: http://${address}:${port}`);
    });
  }
});

// 종료 신호 → 앱이 llama-server 등 자식 프로세스를 정리하도록 정상 종료
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    process.exit(0);
  });
}
