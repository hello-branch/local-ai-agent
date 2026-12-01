/**
 * 업데이트 패키지 서명 키(Ed25519) 생성기
 * =============================================================================
 * 실행: npm run gen:signkey [-- --private <경로>] [-- --public <경로>] [--force]
 *
 * 출력
 *   - 개인키 (기본 keys/update-signing-private.pem)
 *       패키지에 서명할 때만 쓴다(LAA_SIGNING_KEY=<경로> npm run package).
 *       ※ 만든 즉시 인터넷이 끊긴 보안 USB·서명 전용 PC 등 안전한 오프라인 위치로 옮기고 프로젝트 폴더에서는 지운다.
 *         개인키가 새면 누구나 "정상 업데이트"를 만들 수 있다.
 *   - 공개키 (기본 config/update-public-key.pem)
 *       설치본과 함께 배포된다. 폐쇄망 PC의 config/update-public-key.pem이 있으면
 *       apply-update.mjs가 manifest.sig 서명을 반드시 검사한다.
 *
 * 이미 키 파일이 있으면 덮어쓰지 않는다(--force로 강제). 키를 바꾸면 기존 설치본의 공개키도 바꿔야 한다.
 * Node.js 내장 crypto만 사용한다(추가 패키지 없음).
 */
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const option = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const force = argv.includes("--force");
const privatePath = path.resolve(projectRoot, option("--private") ?? path.join("keys", "update-signing-private.pem"));
const publicPath = path.resolve(projectRoot, option("--public") ?? path.join("config", "update-public-key.pem"));

for (const file of [privatePath, publicPath]) {
  if (fs.existsSync(file) && !force) {
    console.error(`[signkey] 오류: 이미 있습니다: ${file}`);
    console.error("[signkey] 키를 바꾸면 기존 설치본의 공개키도 모두 바꿔야 합니다. 정말 새로 만들려면 --force");
    process.exit(1);
  }
}

const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

fs.mkdirSync(path.dirname(privatePath), { recursive: true });
// 개인키는 소유자만 읽을 수 있게 만든다(POSIX 권한. Windows에서는 폴더 ACL로 보호해야 한다).
fs.writeFileSync(privatePath, privateKey, { mode: 0o600 });
fs.mkdirSync(path.dirname(publicPath), { recursive: true });
fs.writeFileSync(publicPath, publicKey);

// 공개키 지문: 폐쇄망 PC에 설치된 공개키가 맞는지 다른 경로(문서·전화)로 대조할 때 쓴다.
// (PEM 줄바꿈 차이에 흔들리지 않게 DER(SPKI) 바이트의 해시를 쓴다 – sign-package·apply-update와 같은 방식)
const fingerprint = createHash("sha256").update(createPublicKey(publicKey).export({ type: "spki", format: "der" })).digest("hex");

console.log("=== 업데이트 서명 키 (Ed25519) ===");
console.log("");
console.log(`공개키: ${publicPath}`);
console.log(`  지문(SHA-256): ${fingerprint}`);
console.log("  → 설치본에 함께 배포됩니다(config/). 이미 설치된 PC에는 이 파일을 config/에 직접 복사하세요.");
console.log("");
console.log(`개인키: ${privatePath}`);
console.log("");
console.log("!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!");
console.log("!! 경고: 개인키를 지금 바로 안전한 오프라인 위치(보안 USB·서명 전용 PC)로 옮기고  !!");
console.log("!!       이 폴더에서는 지우세요. 개인키가 새면 누구나 정상 업데이트로 위장할 수 있습니다. !!");
console.log("!!       Git·패키지·공유 폴더에 절대 넣지 마세요(keys/는 .gitignore에 등록됨).         !!");
console.log("!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!");
console.log("");
console.log("서명: LAA_SIGNING_KEY=<개인키 경로> npm run package");
console.log("      (이미 만든 패키지 폴더에 서명: node scripts/sign-package.mjs <패키지 폴더> --key <개인키 경로>)");
