/**
 * 업데이트 패키지 서명 (manifest.json → manifest.sig, Ed25519)
 * =============================================================================
 * 실행: node scripts/sign-package.mjs <패키지 폴더> [--key <개인키 PEM 경로>]
 *       (--key가 없으면 환경변수 LAA_SIGNING_KEY의 경로를 쓴다)
 *
 * build-package.mjs가 LAA_SIGNING_KEY가 있으면 이 모듈의 signPackage()로 자동 서명한다.
 * 빌드 PC와 서명 PC를 나누고 싶으면, 서명하지 않은 패키지를 서명 전용(오프라인) PC로 옮겨 이 스크립트만 실행하면 된다.
 *
 * 서명 대상: manifest.json 파일의 "바이트 그대로" (JSON을 다시 직렬화하지 않음 → 검사 쪽과 1바이트도 어긋나지 않음)
 * manifest.json에는 모든 파일의 SHA-256이 있으므로, 서명 하나로 패키지 전체의 출처·무결성을 보증한다.
 * manifest.sig 형식: Ed25519 서명의 base64 한 줄
 */
import { createHash, createPrivateKey, createPublicKey, KeyObject, sign, verify } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const MANIFEST_FILE = "manifest.json";
export const SIGNATURE_FILE = "manifest.sig";

/** 공개키 지문 (DER(SPKI)의 SHA-256 – 설치된 공개키 대조용) */
export function publicKeyFingerprint(key) {
  // 이미 공개키 KeyObject면 그대로 쓴다(createPublicKey는 공개키 KeyObject를 받지 않음).
  const publicKey = key instanceof KeyObject && key.type === "public" ? key : createPublicKey(key);
  return createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
}

/**
 * 패키지 폴더의 manifest.json에 서명해 manifest.sig를 쓴다.
 * @returns {{ signaturePath: string, fingerprint: string }}
 */
export function signPackage(packageDir, privateKeyPath) {
  const manifestPath = path.join(packageDir, MANIFEST_FILE);
  if (!fs.existsSync(manifestPath)) throw new Error(`manifest.json이 없습니다: ${manifestPath}`);
  if (!fs.existsSync(privateKeyPath)) throw new Error(`개인키 파일이 없습니다: ${privateKeyPath}`);
  const privatePem = fs.readFileSync(privateKeyPath);
  const privateKey = createPrivateKey(privatePem);
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error(`Ed25519 키가 아닙니다(${privateKey.asymmetricKeyType}).`);

  const bytes = fs.readFileSync(manifestPath);
  // Ed25519는 해시 알고리즘을 따로 지정하지 않는다(null).
  const signature = sign(null, bytes, privateKey);
  // 쓰기 전에 스스로 검증: 키 파일 손상 등으로 잘못된 서명을 배포하지 않게 한다.
  // (개인키 PEM에서 공개키를 유도한다 – KeyObject를 넘기면 private 타입이라 거부됨)
  const publicKey = createPublicKey(privatePem);
  if (!verify(null, bytes, publicKey, signature)) throw new Error("서명 자체 검증에 실패했습니다.");

  const signaturePath = path.join(packageDir, SIGNATURE_FILE);
  fs.writeFileSync(signaturePath, `${signature.toString("base64")}\n`);
  return { signaturePath, fingerprint: publicKeyFingerprint(publicKey) };
}

// ---------------------------------------------------------------------------
// 명령줄 실행
// ---------------------------------------------------------------------------
const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const argv = process.argv.slice(2);
  const keyIndex = argv.indexOf("--key");
  const keyPath = keyIndex >= 0 ? argv[keyIndex + 1] : process.env.LAA_SIGNING_KEY;
  const packageDir = argv.find((arg, index) => !arg.startsWith("--") && index !== keyIndex + 1);
  if (!packageDir || !keyPath) {
    console.error("사용법: node scripts/sign-package.mjs <패키지 폴더> --key <개인키 PEM> (또는 LAA_SIGNING_KEY 환경변수)");
    process.exit(1);
  }
  try {
    const { signaturePath, fingerprint } = signPackage(path.resolve(packageDir), path.resolve(keyPath));
    console.log(`[sign] 서명 완료: ${signaturePath}`);
    console.log(`[sign] 서명 키 공개키 지문(SHA-256): ${fingerprint}`);
    console.log("[sign] 폐쇄망 PC의 config/update-public-key.pem 지문과 같은지 확인하세요.");
  } catch (error) {
    console.error(`[sign] 오류: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
