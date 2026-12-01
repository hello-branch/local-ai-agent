/**
 * POST /api/shell/simulate – 쉘 정책 판정 시뮬레이터 (설계서 §9.4)
 * =============================================================================
 * 명령을 실제로 실행하지 않고, 현재 정책에서 어떻게 판정되는지(자동/승인/거부, 근거 규칙)만 알려 준다.
 * 관리자가 규칙을 고친 뒤 의도대로 동작하는지 확인하는 용도다.
 *   { "command": "git status", "cwd": "." }
 */
import { shellSimulateSchema } from "@/shared/schemas/shell";
import { getContainer } from "@/server/container";
import { handleRoute, ok, readJsonBody } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";
import { workspaceFor } from "@/server/workspace";
import { evaluateShellCommand } from "@/server/tools/shell/shell-policy-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    // [Phase 3] 요청한 사용자의 역할·작업 폴더 기준으로 판정
    const { user } = requireUser(request);
    const { command, cwd } = shellSimulateSchema.parse(await readJsonBody(request));
    const { configService } = getContainer();
    const result = evaluateShellCommand({
      policy: configService.get().shell,
      command,
      cwd,
      workspace: workspaceFor(configService.get(), configService.getPaths().workspaceDir, user),
      channel: "web",
      role: user.role,
    });
    return ok({ ...result, mode: configService.get().shell.mode });
  });
}
