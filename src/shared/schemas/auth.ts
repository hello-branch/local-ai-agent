/**
 * 인증·사용자·API 키 DTO (설계서 §6) – [Phase 3]
 * =============================================================================
 * 서버(Controller 검증)와 화면(React Hook Form)이 같은 스키마를 쓴다.
 *
 * 역할
 *   - admin : 모델·사용자·정책·감사 로그 관리, 공유 컬렉션 관리
 *   - user  : 채팅, 개인 컬렉션·작업 폴더, 본인 API 키, 정책 상한 이하의 개인 설정
 */
import { z } from "zod";

export const userRoleSchema = z.enum(["admin", "user"]);
export type UserRole = z.infer<typeof userRoleSchema>;

/** 사용자 이름: 영문 소문자로 시작, 영문 소문자·숫자·._- (작업 폴더 이름으로도 쓰임) */
const usernameSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9._-]{2,31}$/, "사용자 이름은 영문 소문자로 시작하는 3~32자(영문 소문자·숫자·._-)여야 합니다.");

/** 비밀번호: 8자 이상 (사내망 HTTP 운영이므로 길이 위주로 요구) */
const passwordSchema = z.string().min(8, "비밀번호는 8자 이상이어야 합니다.").max(128, "비밀번호가 너무 깁니다.");

/** POST /api/auth/login */
export const loginSchema = z.object({
  username: z.string().trim().min(1, "사용자 이름을 입력하세요."),
  password: z.string().min(1, "비밀번호를 입력하세요."),
});
export type LoginInput = z.infer<typeof loginSchema>;

/** POST /api/auth/setup – 최초 관리자 비밀번호 설정 (관리자 비밀번호가 없을 때만, 이 PC에서만) */
export const setupSchema = z
  .object({
    displayName: z.string().trim().min(1, "표시 이름을 입력하세요.").max(50),
    password: passwordSchema,
    passwordConfirm: z.string(),
  })
  .refine((v) => v.password === v.passwordConfirm, { path: ["passwordConfirm"], message: "비밀번호가 일치하지 않습니다." });

/** POST /api/auth/password – 본인 비밀번호 변경 */
export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, "현재 비밀번호를 입력하세요."),
    newPassword: passwordSchema,
    newPasswordConfirm: z.string(),
  })
  .refine((v) => v.newPassword === v.newPasswordConfirm, { path: ["newPasswordConfirm"], message: "새 비밀번호가 일치하지 않습니다." });

/** POST /api/admin/users */
export const createUserSchema = z.object({
  username: usernameSchema,
  displayName: z.string().trim().min(1, "표시 이름을 입력하세요.").max(50),
  password: passwordSchema,
  role: userRoleSchema.default("user"),
  /** 일일 토큰 한도 (null = 설정 기본값 사용, 0 = 무제한) */
  dailyTokenQuota: z.number().int().min(0).max(100_000_000).nullable().default(null),
});
export type CreateUserInput = z.infer<typeof createUserSchema>;

/** PATCH /api/admin/users/:id */
export const updateUserSchema = z
  .object({
    displayName: z.string().trim().min(1).max(50),
    role: userRoleSchema,
    disabled: z.boolean(),
    dailyTokenQuota: z.number().int().min(0).max(100_000_000).nullable(),
    /** 관리자가 비밀번호 재설정 */
    password: passwordSchema,
  })
  .partial();
export type UpdateUserInput = z.infer<typeof updateUserSchema>;

/** 로그인한 사용자 (화면·서비스 공용) */
export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
}

/** 관리 화면용 사용자 정보 */
export interface UserInfo extends AuthUser {
  disabled: boolean;
  /** 비밀번호가 설정되어 있는지 (단일 모드 기본 admin은 처음엔 없음) */
  hasPassword: boolean;
  dailyTokenQuota: number | null;
  lockedUntil: string | null;
  createdAt: string;
  lastLoginAt: string | null;
}

// -----------------------------------------------------------------------------
// API 키 (IDE 게이트웨이·MCP)
// -----------------------------------------------------------------------------

/**
 * API 키 권한 범위 (설계서 §6.1)
 *   models:chat : /v1/chat/completions 의 local/* 모델 (코드 채팅·IDE Agent)
 *   agent:docs  : 가상 Agent 모델 agent/docs
 *   agent:data  : 가상 Agent 모델 agent/data
 *   mcp:read    : /mcp 읽기 전용 Tool
 */
/** [Phase 4] models:completion – IDE 코드 자동완성(/v1/completions) */
export const apiKeyScopeSchema = z.enum(["models:chat", "agent:docs", "agent:data", "mcp:read", "models:completion"]);
export type ApiKeyScope = z.infer<typeof apiKeyScopeSchema>;
export const API_KEY_SCOPE_LABELS: Record<ApiKeyScope, string> = {
  "models:chat": "모델 채팅 (local/*)",
  "agent:docs": "문서 Agent (agent/docs)",
  "agent:data": "데이터 Agent (agent/data)",
  "mcp:read": "MCP 읽기 Tool",
  "models:completion": "코드 자동완성 (local/completion)",
};

/** POST /api/api-keys */
export const createApiKeySchema = z.object({
  name: z.string().trim().min(1, "키 이름을 입력하세요.").max(50),
  scopes: z.array(apiKeyScopeSchema).min(1, "권한을 하나 이상 고르세요."),
  /** 만료까지 일수 (생략하면 설정 기본값) */
  expiresInDays: z.number().int().min(1).max(3_650).optional(),
});
export type CreateApiKeyInput = z.infer<typeof createApiKeySchema>;

/** API 키 정보 (원문 키는 만들 때 한 번만 보여 주고 저장하지 않는다) */
export interface ApiKeyInfo {
  id: string;
  userId: string;
  username: string;
  name: string;
  /** 키 앞부분 (구분용, 예: lak_3fA9) */
  prefix: string;
  scopes: ApiKeyScope[];
  expiresAt: string;
  createdAt: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  revokedAt: string | null;
}
