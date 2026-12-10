/**
 * 접속 허용 PC (관리 → 접속 허용)
 *   - 주소 형식 검사(IPv4 / IPv4 CIDR / IPv6)와 중복 거부
 *   - NetworkAccessService: 저장·조회·감사 기록
 *   - 운영 서버 검사기(scripts/lib/ip-access.mjs): 루프백·이 PC 자동 허용, 설정 파일·DB 목록,
 *     목록 갱신, 읽기 실패 시 이전 목록 유지
 *   - 앱이 저장한 DB 값을 운영 서버가 그대로 읽는지 (settings 키 일치)
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AppDatabase } from "@/server/db/database";
import { AuditRepository } from "@/server/repositories/audit-repository";
import { SettingsRepository } from "@/server/repositories/settings-repository";
import { localAddresses, NetworkAccessService } from "@/server/services/network-access-service";
import { ALLOWED_CLIENTS_KEY, allowedClientsSchema, isValidIpRule } from "@/shared/schemas/network";
// 운영 서버 스크립트 모듈 (Node 기본 모듈만 쓰는 .mjs)
import * as ipAccess from "../scripts/lib/ip-access.mjs";
import { createTestServices, tempDir } from "./helpers";

describe("접속 허용 주소 형식", () => {
  it("IPv4·IPv4 대역·IPv6를 받고 잘못된 값은 거부한다", () => {
    for (const ok of ["192.168.0.21", "10.0.0.0/8", "192.168.123.0/24", "0.0.0.0/0", "fd00::21", "::1", "2001:db8:0:0:0:0:0:1"]) {
      expect(isValidIpRule(ok), ok).toBe(true);
    }
    for (const bad of ["", "192.168.0", "192.168.0.256", "192.168.0.1/33", "192.168.0.1/24/1", "fd00::/64", "abc", "1:2:3:4:5:6:7:8:9", "1::2::3", "http://x"]) {
      expect(isValidIpRule(bad), bad).toBe(false);
    }
  });

  it("같은 주소를 두 번 등록할 수 없다", () => {
    const result = allowedClientsSchema.safeParse([{ address: "192.168.0.21" }, { address: " 192.168.0.21 ", label: "다시" }]);
    expect(result.success).toBe(false);
  });
});

describe("NetworkAccessService", () => {
  function setup() {
    const { configService, database, admin } = createTestServices();
    const settings = new SettingsRepository(database);
    const audit = new AuditRepository(database);
    const service = new NetworkAccessService(configService, settings, audit, () => ["192.168.123.102"]);
    return { service, settings, audit, admin };
  }

  it("등록 목록을 저장·조회하고 이 PC 주소를 함께 보여 준다", () => {
    const { service, admin } = setup();
    service.setClients(admin, [{ address: "192.168.123.21", label: "김철수 노트북" }, { address: "10.0.0.0/24" }]);
    const info = service.getInfo();
    expect(info.clients).toEqual([
      { address: "192.168.123.21", label: "김철수 노트북" },
      { address: "10.0.0.0/24", label: "" },
    ]);
    expect(info.thisPcAddresses).toEqual(["192.168.123.102"]);
  });

  it("잘못된 주소는 저장하지 않는다", () => {
    const { service, admin } = setup();
    expect(() => service.setClients(admin, [{ address: "999.1.1.1" }])).toThrow();
    expect(service.listClients()).toEqual([]);
  });

  it("추가·삭제한 주소를 감사 로그에 남긴다", () => {
    const { service, audit, admin } = setup();
    service.setClients(admin, [{ address: "192.168.123.21" }]);
    service.setClients(admin, [{ address: "192.168.123.22" }], "127.0.0.1");
    const [latest] = audit.list({ kind: "admin", limit: 1 });
    expect(latest).toMatchObject({ action: "network.allowed_clients.update", ip: "127.0.0.1" });
    expect(latest!.detail).toMatchObject({ added: ["192.168.123.22"], removed: ["192.168.123.21"], total: 1 });
  });

  it("이 PC 주소에서 루프백·링크 로컬은 뺀다", () => {
    const fake = {
      lo: [{ address: "127.0.0.1", internal: true }],
      eth: [
        { address: "192.168.123.102", internal: false },
        { address: "169.254.1.2", internal: false },
        { address: "fe80::1%12", internal: false },
        { address: "fd00::5", internal: false },
      ],
    } as unknown as Parameters<typeof localAddresses>[0];
    expect(localAddresses(fake)).toEqual(["192.168.123.102", "fd00::5"]);
  });
});

describe("운영 서버 접속 검사 (scripts/lib/ip-access.mjs)", () => {
  it("루프백·이 PC·설정 파일·DB 목록을 허용하고 나머지는 막는다", async () => {
    const access = ipAccess.createIpAccess({
      readFileRules: () => ["10.0.0.0/24"],
      readDbRules: async () => ["192.168.123.21"],
      readLocalAddresses: () => ["192.168.123.102"],
    });
    expect(await access.isAllowed("127.0.0.1")).toBe(true);
    expect(await access.isAllowed("::1")).toBe(true);
    expect(await access.isAllowed("::ffff:192.168.123.102")).toBe(true); // 이 PC (자동 허용)
    expect(await access.isAllowed("10.0.0.77")).toBe(true); // 설정 파일 대역
    expect(await access.isAllowed("192.168.123.21")).toBe(true); // 관리 화면 등록
    expect(await access.isAllowed("192.168.123.22")).toBe(false);
    expect(await access.isAllowed("")).toBe(false);
  });

  it("목록을 다시 읽어 재시작 없이 반영하고, 읽기 실패 시 이전 목록을 유지한다", async () => {
    let db: string[] = [];
    let failFile = false;
    const access = ipAccess.createIpAccess({
      readFileRules: () => {
        if (failFile) throw new Error("JSONC 문법 오류");
        return ["10.0.0.5"];
      },
      readDbRules: async () => db,
      readLocalAddresses: () => [],
      rulesTtlMs: 0,
    });
    expect(await access.isAllowed("192.168.123.21")).toBe(false);
    db = ["192.168.123.21"];
    expect(await access.isAllowed("192.168.123.21")).toBe(true);
    failFile = true;
    expect(await access.isAllowed("10.0.0.5")).toBe(true);
  });

  it("앱이 DB에 저장한 목록을 운영 서버가 그대로 읽는다", async () => {
    expect(ipAccess.ALLOWED_CLIENTS_KEY).toBe(ALLOWED_CLIENTS_KEY);
    const file = path.join(tempDir("laa-net-"), "app.db");
    expect(await ipAccess.readDbAllowedClients(file)).toEqual([]); // DB 파일이 아직 없음

    const database = new AppDatabase(file);
    const settings = new SettingsRepository(database);
    settings.set(ALLOWED_CLIENTS_KEY, [{ address: "192.168.123.21", label: "A" }, { address: "10.0.0.0/24", label: "" }]);
    expect(await ipAccess.readDbAllowedClients(file)).toEqual(["192.168.123.21", "10.0.0.0/24"]);
    database.db.close();
  });
});
