/**
 * 클라이언트 식별자(IP) 추출
 * =============================================================================
 * [Phase 3] 운영 서버(scripts/server.mjs)가 소켓의 실제 주소를 x-laa-client-ip 헤더에 넣어 준다.
 * 클라이언트가 보낸 같은 이름의 헤더는 서버가 덮어쓰므로 위조할 수 없다.
 * (X-Forwarded-For는 위조 가능하므로 사용하지 않는다)
 * 개발 서버(next dev)는 127.0.0.1에만 열리므로 헤더가 없으면 이 PC로 본다.
 */
import { clientIpOf } from "./auth";

export function clientKeyOf(request: Request): string {
  return clientIpOf(request.headers);
}
