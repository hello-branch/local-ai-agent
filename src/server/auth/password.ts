/**
 * 비밀번호 해시 (scrypt) – [Phase 3]
 * =============================================================================
 * [설계 변경] 설계서의 bcrypt 대신 Node.js 내장 crypto.scrypt를 쓴다.
 *   - 메모리를 많이 쓰는(memory-hard) 알고리즘이라 GPU 대입 공격에 강하다.
 *   - 네이티브 모듈(bcrypt) 빌드·반입이 필요 없다.
 *
 * 저장 형식: "scrypt$N$r$p$<salt base64>$<hash base64>"
 *   매개변수를 함께 저장하므로 나중에 강도를 올려도 기존 해시를 검증할 수 있다.
 * 비교는 timingSafeEqual로 해 응답 시간 차이로 정보가 새지 않게 한다.
 */
import { randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from "node:crypto";

const scrypt = (password: string, salt: Buffer, keylen: number, options: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) =>
    scryptCallback(password, salt, keylen, options, (error, key) => (error ? reject(error) : resolve(key))),
  );

/** 기본 강도: N=2^15, r=8, p=1 (약 32MB 메모리, 수십 ms) */
const PARAMS = { N: 32_768, r: 8, p: 1 };
const KEY_LENGTH = 64;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEY_LENGTH, { ...PARAMS, maxmem: 128 * 1024 * 1024 });
  return ["scrypt", PARAMS.N, PARAMS.r, PARAMS.p, salt.toString("base64"), key.toString("base64")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algorithm, n, r, p, saltB64, hashB64] = stored.split("$");
  if (algorithm !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64");
  const key = await scrypt(password, Buffer.from(saltB64, "base64"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: 128 * 1024 * 1024,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}
