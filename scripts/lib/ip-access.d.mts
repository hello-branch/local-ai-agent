/** scripts/lib/ip-access.mjs 타입 선언 (테스트에서 TypeScript로 불러올 때 사용) */
export declare const ALLOWED_CLIENTS_KEY: string;
export declare function normalizeIp(ip: string | undefined | null): string;
export declare function matchesRule(ip: string, rule: string): boolean;
export declare function isLoopbackIp(ip: string): boolean;
export declare function localAddresses(): string[];
export declare function readDbAllowedClients(databaseFile: string): Promise<string[]>;

export interface IpAccess {
  isAllowed(rawIp: string | undefined | null): Promise<boolean>;
  snapshot(): Promise<{ local: string[]; rules: string[] }>;
}

export declare function createIpAccess(options: {
  readFileRules: () => string[];
  readDbRules: () => Promise<string[]>;
  readLocalAddresses?: () => string[];
  rulesTtlMs?: number;
  localTtlMs?: number;
}): IpAccess;
