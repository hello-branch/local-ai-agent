/**
 * 접속 허용 PC (관리 → 접속 허용) – 서버·브라우저 공용 스키마
 * =============================================================================
 * 등록 목록은 DB settings 테이블의 "network_allowed_clients" 키에 저장되고,
 * 운영 서버(scripts/server.mjs → scripts/lib/ip-access.mjs)가 몇 초마다 다시 읽어 접속을 허용한다.
 * 형식: IPv4 주소(192.168.0.21), IPv4 CIDR(192.168.0.0/24), IPv6 주소(fd00::21)
 */
import { z } from "zod";

/** DB settings 키 (scripts/lib/ip-access.mjs의 ALLOWED_CLIENTS_KEY와 같아야 함) */
export const ALLOWED_CLIENTS_KEY = "network_allowed_clients";

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function isIpv6(value: string): boolean {
  if (!/^[0-9a-f:]+$/i.test(value) || !value.includes(":")) return false;
  const doubleColons = value.split("::").length - 1;
  if (doubleColons > 1) return false;
  const groups = value.split(":").filter((g) => g !== "");
  if (groups.some((g) => g.length > 4)) return false;
  return doubleColons === 1 ? groups.length <= 7 : groups.length === 8;
}

/** 허용 규칙 형식 검사 (IPv4 / IPv4 CIDR / IPv6) */
export function isValidIpRule(value: string): boolean {
  const v = value.trim();
  if (v.includes("/")) {
    const [base, bits, ...rest] = v.split("/");
    return rest.length === 0 && IPV4.test(base ?? "") && /^\d{1,2}$/.test(bits ?? "") && Number(bits) <= 32;
  }
  return IPV4.test(v) || isIpv6(v);
}

/** 등록한 PC 1대 (또는 대역 1개) */
export const allowedClientSchema = z.object({
  address: z
    .string()
    .trim()
    .min(1, "주소를 입력하세요.")
    .refine(isValidIpRule, "IPv4 주소(192.168.0.21), IPv4 대역(192.168.0.0/24), IPv6 주소 형식이어야 합니다."),
  /** 이름·메모 (예: 김철수 노트북) */
  label: z.string().trim().max(50, "이름은 50자 이하로 적으세요.").default(""),
});
export type AllowedClient = z.infer<typeof allowedClientSchema>;

/** PUT /api/admin/network – 등록 목록 전체 저장 */
export const allowedClientsSchema = z
  .array(allowedClientSchema)
  .max(200, "200개까지 등록할 수 있습니다.")
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    list.forEach((client, index) => {
      const key = client.address.toLowerCase();
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: [index, "address"], message: `이미 등록한 주소입니다: ${client.address}` });
      seen.add(key);
    });
  });

/** GET /api/admin/network 응답 */
export interface NetworkAccessInfo {
  /** 운영 모드 – single이면 다른 PC는 접속할 수 없다(다중 사용자 모드 필요) */
  mode: "single" | "multi";
  /** 접속 허용 검사가 실제로 적용되는지 (운영 서버 npm start에서만 적용, 개발 서버는 이 PC 전용) */
  enforced: boolean;
  /** 이 PC의 네트워크 주소 – 자동으로 허용된다 */
  thisPcAddresses: string[];
  /** 앱 포트 (접속 주소 안내용) */
  port: number;
  /** 설정 파일 network.allowedIps (화면에서는 읽기 전용) */
  fileAllowedIps: string[];
  /** 관리 화면에서 등록한 PC */
  clients: AllowedClient[];
}
