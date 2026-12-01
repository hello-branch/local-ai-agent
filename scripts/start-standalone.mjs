/**
 * 운영 실행 스크립트 (standalone 빌드 실행)
 * =============================================================================
 * 실행: npm start   (먼저 npm run build 필요)
 *
 * next.config.ts의 output: "standalone" 빌드는 `next start` 대신 Node로 직접 실행해야 한다.
 * 이 스크립트가 그 준비를 대신한다.
 *
 *   1) 정적 파일(.next/static, public)을 standalone 폴더로 복사
 *      (Next.js standalone 빌드는 정적 파일을 자동으로 포함하지 않는다)
 *   2) 환경변수 설정
 *      - LAA_APP_ROOT : 프로젝트 루트. 서버가 작업 폴더를 .next/standalone으로 바꾸므로,
 *                       config/·data/·bin/ 상대 경로가 프로젝트 루트 기준이 되도록 알려 준다.
 *      - PORT         : 포트 (기본 3000)
 *      - HOSTNAME     : 지정하면 바인딩 주소를 강제. 생략하면 설정(network.bindHost, mode)에 따름
 *      - NEXT_TELEMETRY_DISABLED=1 : 사용 통계 전송 차단 (폐쇄망)
 *   3) [Phase 3] scripts/server.mjs 실행 (접속 IP 허용 목록 검사 + 접속자 IP 전달)
 *      Ctrl+C 등 종료 신호를 자식 프로세스에 그대로 전달한다.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const standaloneDir = path.join(projectRoot, ".next", "standalone");

if (!fs.existsSync(path.join(standaloneDir, "server.js"))) {
  console.error("[start] .next/standalone/server.js가 없습니다. 먼저 `npm run build`를 실행하세요.");
  process.exit(1);
}

// 1) 정적 파일 복사 (빌드할 때마다 바뀌므로 매번 덮어쓴다)
const copies = [
  [path.join(projectRoot, ".next", "static"), path.join(standaloneDir, ".next", "static")],
  [path.join(projectRoot, "public"), path.join(standaloneDir, "public")],
];
for (const [from, to] of copies) {
  if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true, force: true });
}

// 2) 환경변수 (이미 지정된 값은 그대로 사용)
const env = {
  ...process.env,
  LAA_APP_ROOT: process.env.LAA_APP_ROOT ?? projectRoot,
  PORT: process.env.PORT ?? "3000",
  NEXT_TELEMETRY_DISABLED: "1",
  NODE_ENV: "production",
};

// 3) 실행
const child = spawn(process.execPath, [path.join(projectRoot, "scripts", "server.mjs")], { cwd: projectRoot, env, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code) => process.exit(code ?? 0));
