/**
 * 접속 IP 허용 검사 (운영 서버 scripts/server.mjs 전용)
 * =============================================================================
 * 허용 기준 (하나라도 맞으면 허용)
 *   1) 루프백 (127.0.0.1, ::1)
 *   2) 이 PC 자신의 네트워크 주소 – 자동 등록. 1분마다 다시 읽어 DHCP로 주소가 바뀌어도 따라간다.
 *   3) 설정 파일 network.allowedIps (IPv4, IPv4 CIDR, IPv6)
 *   4) 관리 → 접속 허용 화면에서 등록한 PC (DB settings 테이블의 network_allowed_clients)
 * 3)·4)는 몇 초마다 다시 읽으므로 서버를 다시 시작하지 않아도 반영된다.
 *
 * 폐쇄망 반입본에는 프로젝트 node_modules가 없으므로 Node 기본 모듈만 쓴다.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";

/** DB에 저장된 접속 허용 목록의 settings 키 (src/server/services/network-access-service.ts와 같아야 함) */
export const ALLOWED_CLIENTS_KEY = "network_allowed_clients";

/** IPv4-mapped IPv6(::ffff:1.2.3.4) → IPv4 */
export function normalizeIp(ip) {
  if (!ip) return "";
  return ip.startsWith("::ffff:") && net.isIPv4(ip.slice(7)) ? ip.slice(7) : ip;
}

const ipv4ToInt = (ip) => ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;

/** ip가 규칙(주소 또는 IPv4 CIDR)과 일치하는지 */
export function matchesRule(ip, rule) {
  const value = String(rule).trim();
  if (value.includes("/")) {
    const [base, bitsText] = value.split("/");
    const bits = Number(bitsText);
    if (!net.isIPv4(base) || !net.isIPv4(ip) || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
  }
  return normalizeIp(value).toLowerCase() === ip.toLowerCase();
}

/** 루프백 주소인지 */
export function isLoopbackIp(ip) {
  return ip === "::1" || /^127\.\d+\.\d+\.\d+$/.test(ip);
}

/** 이 PC의 네트워크 주소 목록 (루프백·링크 로컬 제외) */
export function localAddresses() {
  const result = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.internal) continue;
      const address = normalizeIp(item.address.split("%")[0]);
      if (address.startsWith("169.254.") || address.toLowerCase().startsWith("fe80:")) continue;
      result.push(address);
    }
  }
  return [...new Set(result)];
}

/**
 * DB에서 관리 화면 등록 목록을 읽는다.
 *   - DB 파일이나 settings 테이블이 아직 없으면(첫 실행 직후) 빈 목록
 *   - 그 밖의 오류(잠김 등)는 그대로 던진다 → createIpAccess가 이전 목록을 유지하고 다음 갱신 때 다시 읽는다.
 * @param {string} databaseFile DB 파일 절대 경로
 * @returns {Promise<string[]>} 주소·CIDR 목록
 */
export async function readDbAllowedClients(databaseFile) {
  if (!databaseFile || databaseFile === ":memory:" || !fs.existsSync(databaseFile)) return [];
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get();
    if (!table) return [];
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(ALLOWED_CLIENTS_KEY);
    if (!row) return [];
    const parsed = JSON.parse(String(row.value));
    return Array.isArray(parsed)
      ? parsed.map((entry) => (typeof entry === "string" ? entry : entry?.address)).filter((v) => typeof v === "string" && v.trim())
      : [];
  } finally {
    db.close();
  }
}

/**
 * 접속 허용 검사기를 만든다.
 * @param {object} options
 * @param {() => string[]} options.readFileRules 설정 파일 network.allowedIps 읽기
 * @param {() => Promise<string[]>} options.readDbRules DB 등록 목록 읽기
 * @param {() => string[]} [options.readLocalAddresses] 이 PC 주소 읽기 (테스트용 주입)
 * @param {number} [options.rulesTtlMs] 설정·DB 목록 다시 읽는 간격
 * @param {number} [options.localTtlMs] 이 PC 주소 다시 읽는 간격
 */
export function createIpAccess({
  readFileRules,
  readDbRules,
  readLocalAddresses = localAddresses,
  rulesTtlMs = 3_000,
  localTtlMs = 60_000,
}) {
  let fileRules = [];
  let dbRules = [];
  let local = [];
  let rulesAt = -Infinity;
  let localAt = -Infinity;
  let pending = null;

  async function refresh(now = Date.now()) {
    if (now - localAt >= localTtlMs) {
      try {
        local = readLocalAddresses();
      } catch {
        // 주소를 못 읽으면 이전 값 유지
      }
      localAt = now;
    }
    if (now - rulesAt >= rulesTtlMs) {
      if (!pending) {
        pending = (async () => {
          // 읽기에 실패하면(설정 파일을 고치는 중 문법 오류 등) 이전 값을 유지한다.
          try {
            fileRules = readFileRules();
          } catch {
            // 이전 값 유지
          }
          try {
            dbRules = await readDbRules();
          } catch {
            // 이전 값 유지
          }
          rulesAt = Date.now();
        })().finally(() => {
          pending = null;
        });
      }
      await pending;
    }
  }

  return {
    /** 접속 허용 여부 (목록은 필요할 때만 다시 읽는다) */
    async isAllowed(rawIp) {
      const ip = normalizeIp(rawIp);
      if (!ip) return false;
      if (isLoopbackIp(ip)) return true;
      await refresh();
      if (local.some((address) => address.toLowerCase() === ip.toLowerCase())) return true;
      return [...fileRules, ...dbRules].some((rule) => matchesRule(ip, rule));
    },
    /** 시작 로그용 현재 상태 */
    async snapshot() {
      await refresh();
      return { local: [...local], rules: [...fileRules, ...dbRules] };
    },
  };
}
