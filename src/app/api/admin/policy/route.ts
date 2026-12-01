/**
 * /api/admin/policy – 관리자 정책 (설정 계층 3단계, 관리자 전용) – [Phase 3]
 * =============================================================================
 * GET : { policy, fileConfig } – 현재 정책과, 비교용 설정 파일 값(실행 상한·모델 지정 등)
 * PUT : AdminPolicy 저장 → 즉시 모든 요청에 반영. 설정 범위를 벗어나면 400
 */
import { adminPolicySchema } from "@/shared/schemas/admin";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    requireUser(request, { admin: true });
    const { policyService, configService } = getContainer();
    const file = configService.getFileConfig();
    return ok({
      policy: policyService.getPolicy(),
      // 정책 항목을 비워 두면 쓰이는 설정 파일 값 (화면에서 "기본값"으로 표시)
      fileConfig: {
        limits: { ...file.agent, maxTokensPerResponse: file.llm.maxTokensPerResponse, temperature: file.llm.temperature },
        shellMode: file.shell.mode,
        gatewayMaxRequestsPerMinute: file.gateway.maxRequestsPerMinute,
        defaultDailyTokenQuota: file.users.defaultDailyTokenQuota,
        fastModelId: file.llm.fastModelId,
        qualityModelId: file.llm.qualityModelId,
        embeddingModelId: file.embedding.modelId,
      },
    });
  });
}

export async function PUT(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request, { admin: true });
    const policy = adminPolicySchema.parse(await readJsonBody(request));
    return ok(getContainer().policyService.setPolicy(user, policy));
  });
}
