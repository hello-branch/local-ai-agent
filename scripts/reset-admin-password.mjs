/**
 * 관리자 비밀번호 초기화 – npm run reset:admin (오프라인 패키지: reset-admin.bat)
 * =============================================================================
 * 관리자 비밀번호를 잊었을 때 서버 PC에서 실행한다. 자세한 동작은 scripts/lib/admin-reset.mjs 참고.
 *
 * 사용법
 *   npm run reset:admin                 # 확인 질문 후 실행
 *   npm run reset:admin -- --yes        # 확인 질문 없이 실행
 *   npm run reset:admin -- --port 3100  # 서버를 다른 포트로 띄워 쓰는 경우 (실행 중 확인용)
 *
 * 순서
 *   1) 서버가 켜져 있으면 중단한다. (서버가 쓰는 중에 계정을 바꾸지 않도록 – 먼저 서버를 끈다)
 *   2) DB 백업 → 관리자 비밀번호 비우기 → 관리자 세션 삭제 → 감사 기록
 *   3) 서버를 다시 켜고 서버 PC에서 http://127.0.0.1:<포트>/login 을 열어 새 비밀번호를 정한다.
 */
import net from "node:net";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { resetAdminPasswords } from "./lib/admin-reset.mjs";
import { configFilePath, databaseFilePath, readJsoncFile } from "./lib/jsonc-config.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appRoot = process.env.LAA_APP_ROOT ?? projectRoot;

const args = process.argv.slice(2);
const yes = args.includes("--yes") || args.includes("-y");
const portIndex = args.indexOf("--port");
const port = Number(portIndex >= 0 ? args[portIndex + 1] : (process.env.PORT ?? 3000));

/** 이 PC의 앱 포트에 서버가 떠 있는지 */
function isServerRunning(targetPort) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: targetPort });
    const done = (running) => {
      socket.destroy();
      resolve(running);
    };
    socket.setTimeout(1_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function fail(message) {
  console.error(`\n[reset:admin] ${message}`);
  process.exit(1);
}

// 1) 설정·DB 경로
const configFile = configFilePath(appRoot);
let config = {};
try {
  config = readJsoncFile(configFile);
} catch (error) {
  console.warn(`[reset:admin] 설정 파일을 읽지 못해 기본 DB 경로(data/app.db)를 씁니다: ${error.message}`);
}
const databaseFile = databaseFilePath(appRoot, config);

// 2) 서버 실행 중이면 중단
if (!Number.isInteger(port) || port <= 0) fail(`포트 값이 올바르지 않습니다: ${args[portIndex + 1]}`);
if (await isServerRunning(port)) {
  fail(`서버가 실행 중입니다(127.0.0.1:${port}). 서버를 먼저 끈 뒤 다시 실행하세요.`);
}

// 3) 확인
console.log("관리자 비밀번호 초기화");
console.log(`  DB 파일: ${databaseFile}`);
console.log("  - 모든 관리자 계정의 비밀번호를 비우고 로그인 잠금을 풉니다.");
console.log("  - 관리자 계정의 로그인 세션을 모두 끊습니다.");
console.log("  - 실행 전에 DB를 백업합니다. (일반 사용자 계정·문서·기록은 바뀌지 않습니다)");
if (!yes) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("계속할까요? (y/N) ")).trim().toLowerCase();
  rl.close();
  if (answer !== "y" && answer !== "yes") {
    console.log("취소했습니다.");
    process.exit(0);
  }
}

// 4) 실행
try {
  const result = await resetAdminPasswords(databaseFile);
  console.log("\n완료했습니다.");
  console.log(`  비밀번호를 비운 관리자: ${result.admins.map((a) => `${a.username}(${a.displayName})`).join(", ")}`);
  console.log(`  끊은 세션: ${result.sessionsRemoved}개`);
  if (result.backupFile) console.log(`  백업: ${result.backupFile}`);
  console.log("\n다음 순서");
  console.log("  1) 서버를 다시 켭니다. (npm start 또는 start.bat)");
  console.log(`  2) 이 PC에서 http://127.0.0.1:${port}/login 을 열면 최초 관리자 설정 화면이 나옵니다.`);
  console.log(`  3) 새 비밀번호를 정하면 '${result.setupAccount}' 계정에 적용됩니다.`);
  if (result.admins.length > 1) {
    console.log("  4) 다른 관리자 계정은 관리 → 사용자에서 비밀번호를 다시 정해 주세요.");
  }
} catch (error) {
  fail(`초기화하지 못했습니다: ${error.message}`);
}
