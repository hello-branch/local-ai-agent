/**
 * IDE 게이트웨이용 API 키 생성기
 * =============================================================================
 * 실행: npm run gen:apikey
 *
 * 출력
 *   - API 키 원문 (lak_로 시작): IDE 확장 설정(apiKey)에 넣는다. 다시 볼 수 없으니 안전하게 전달한다.
 *   - SHA-256 해시: config/agent.config.jsonc 의 gateway.apiKeySha256 배열에 추가한다.
 *
 * 서버는 해시만 저장하므로 설정 파일이 유출되어도 원문 키를 알 수 없다.
 * Phase 3에서는 웹 UI에서 사용자별로 발급·폐기하는 기능으로 대체된다.
 */
import { createHash, randomBytes } from "node:crypto";

// 32바이트(256비트) 무작위 값 → URL에 안전한 base64 문자열
const key = `lak_${randomBytes(32).toString("base64url")}`;
const hash = createHash("sha256").update(key).digest("hex");

console.log("=== IDE 게이트웨이 API 키 ===");
console.log("");
console.log("1) API 키 (IDE 확장 설정의 apiKey에 입력, 이 화면을 닫으면 다시 볼 수 없음)");
console.log(`   ${key}`);
console.log("");
console.log("2) SHA-256 해시 (config/agent.config.jsonc → gateway.apiKeySha256 배열에 추가)");
console.log(`   "${hash}"`);
console.log("");
console.log('3) 설정에서 gateway.requireApiKey 를 true 로 바꾸면 키 없는 요청은 거부됩니다.');
