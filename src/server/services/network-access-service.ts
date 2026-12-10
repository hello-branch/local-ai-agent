/**
 * NetworkAccessService – 접속 허용 PC 관리 (관리 → 접속 허용)
 * =============================================================================
 * - 이 PC(에이전트를 실행하는 컴퓨터)의 네트워크 주소는 자동으로 허용된다.
 *   운영 서버(scripts/lib/ip-access.mjs)가 직접 읽으므로 여기서는 화면 안내용으로만 보여 준다.
 * - 다른 PC는 관리자가 화면에서 등록한다. 목록은 DB settings 테이블에 저장되고,
 *   운영 서버가 몇 초마다 다시 읽어 서버 재시작 없이 반영된다.
 * - 설정 파일 network.allowedIps도 계속 함께 적용된다(화면에서는 읽기 전용으로 표시).
 */
import os from "node:os";
import type { AuthUser } from "@/shared/schemas/auth";
import { ALLOWED_CLIENTS_KEY, allowedClientsSchema, type AllowedClient, type NetworkAccessInfo } from "@/shared/schemas/network";
import type { AuditRepository } from "../repositories/audit-repository";
import type { SettingsRepository } from "../repositories/settings-repository";
import type { ConfigService } from "./config-service";

/** 이 PC의 네트워크 주소 (루프백·링크 로컬 제외) – scripts/lib/ip-access.mjs의 localAddresses와 같은 규칙 */
export function localAddresses(interfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces()): string[] {
  const result: string[] = [];
  for (const list of Object.values(interfaces)) {
    for (const item of list ?? []) {
      if (item.internal) continue;
      let address = item.address.split("%")[0] ?? "";
      if (address.startsWith("::ffff:")) address = address.slice(7);
      if (address.startsWith("169.254.") || address.toLowerCase().startsWith("fe80:")) continue;
      result.push(address);
    }
  }
  return [...new Set(result)];
}

export class NetworkAccessService {
  constructor(
    private readonly configService: ConfigService,
    private readonly settings: SettingsRepository,
    private readonly audit: AuditRepository,
    private readonly readLocalAddresses: () => string[] = () => localAddresses(),
  ) {}

  /** 등록 목록 (저장된 값이 잘못됐으면 빈 목록) */
  listClients(): AllowedClient[] {
    const parsed = allowedClientsSchema.safeParse(this.settings.get(ALLOWED_CLIENTS_KEY) ?? []);
    return parsed.success ? parsed.data : [];
  }

  getInfo(): NetworkAccessInfo {
    const config = this.configService.get();
    return {
      mode: config.mode,
      enforced: process.env.NODE_ENV === "production",
      thisPcAddresses: this.readLocalAddresses(),
      port: Number(process.env.PORT ?? 3000),
      fileAllowedIps: this.configService.getFileConfig().network.allowedIps,
      clients: this.listClients(),
    };
  }

  /** 등록 목록 전체 저장 (형식·중복 검사 후) + 감사 기록 */
  setClients(actor: AuthUser, input: unknown, ip: string | null = null): AllowedClient[] {
    const clients = allowedClientsSchema.parse(input);
    const before = this.listClients();
    this.settings.set(ALLOWED_CLIENTS_KEY, clients, actor.id);

    const beforeSet = new Set(before.map((c) => c.address.toLowerCase()));
    const afterSet = new Set(clients.map((c) => c.address.toLowerCase()));
    this.audit.add({
      userId: actor.id,
      kind: "admin",
      action: "network.allowed_clients.update",
      target: null,
      ok: true,
      detail: {
        added: clients.filter((c) => !beforeSet.has(c.address.toLowerCase())).map((c) => c.address),
        removed: before.filter((c) => !afterSet.has(c.address.toLowerCase())).map((c) => c.address),
        total: clients.length,
      },
      ip,
    });
    return clients;
  }
}
