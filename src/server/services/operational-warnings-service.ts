/**
 * OperationalWarningsService – 관리자 대시보드용 운영 경고 모음
 * =============================================================================
 * 서비스가 이미 알고 있는 "운영자가 손봐야 할 상태"를 한곳에 모은다. 새 검사는 하지 않는다.
 *
 *   - 설정 파일 오류: 실행 중 agent.config.jsonc를 잘못 고치면 ConfigService는 마지막 정상 설정으로
 *     계속 동작한다. 서비스는 멈추지 않지만 관리자는 "고친 값이 적용되지 않았다"는 걸 모르기 쉬우므로
 *     파일 경로·오류 위치(줄·열)와 함께 눈에 띄게 알린다.
 *   - 재시작 필요: 실행 중 설정의 mode를 바꿨지만 서버는 시작 때 정한 mode(바인딩·인증)로 동작 중
 *   - 플러그인: 승인 후 파일이 바뀌어 재승인이 필요한 것(changed), 형식 오류(error)
 *
 * 테스트에서 가짜 객체를 넣기 쉽도록 필요한 메서드만 가진 인터페이스로 의존성을 받는다.
 */
import type { PluginInfo } from "@/shared/schemas/admin";
import type { OperationalWarning } from "@/shared/types/operational-warning";

/** 설정 파일 상태 공급자 (ConfigService가 구현) */
export interface ConfigFileStatusSource {
  readonly sourcePath: string;
  fileError(): string | null;
  /** 설정의 mode와 서버 시작 때 고정한 mode의 차이 (없으면 null) */
  modeMismatch?(): { configured: "single" | "multi"; effective: "single" | "multi" } | null;
}

const MODE_LABEL = { single: "단일 사용자(single)", multi: "다중 사용자(multi)" } as const;

/** 플러그인 목록 공급자 (PluginService가 구현) */
export interface PluginListSource {
  list(): PluginInfo[];
}

export class OperationalWarningsService {
  constructor(
    private readonly config: ConfigFileStatusSource,
    private readonly plugins: PluginListSource,
  ) {}

  /** 지금 표시할 경고 목록 (심각한 것부터) */
  list(): OperationalWarning[] {
    const warnings: OperationalWarning[] = [];

    const fileError = this.config.fileError();
    if (fileError) {
      warnings.push({
        id: "config-file",
        kind: "config-file",
        severity: "error",
        title: "설정 파일에 오류가 있습니다",
        message: fileError,
        filePath: this.config.sourcePath,
        status: "마지막 정상 설정으로 동작 중입니다. 파일을 고치면 다음 요청부터 자동으로 반영됩니다.",
      });
    }

    const mismatch = this.config.modeMismatch?.() ?? null;
    if (mismatch) {
      warnings.push({
        id: "restart-required:mode",
        kind: "restart-required",
        severity: "error",
        title: "운영 모드를 바꾸려면 서버를 다시 시작해야 합니다",
        message: `설정 파일의 mode는 ${MODE_LABEL[mismatch.configured]}이지만, 서버는 시작할 때 정한 ${MODE_LABEL[mismatch.effective]} 모드(바인딩 주소·로그인 방식)로 동작 중입니다.`,
        filePath: this.config.sourcePath,
        status: `서버를 다시 시작할 때까지 ${MODE_LABEL[mismatch.effective]} 모드를 유지합니다.`,
      });
    }

    // 플러그인 목록을 읽다 실패해도 대시보드 전체가 실패하지 않도록 경고 하나로 바꾼다.
    let plugins: PluginInfo[] = [];
    try {
      plugins = this.plugins.list();
    } catch (error) {
      warnings.push({
        id: "plugin-list",
        kind: "plugin-error",
        severity: "warning",
        title: "플러그인 목록을 읽지 못했습니다",
        message: error instanceof Error ? error.message : String(error),
        href: "/admin/plugins",
      });
    }
    for (const plugin of plugins) {
      if (plugin.status === "error") {
        warnings.push({
          id: `plugin-error:${plugin.id}`,
          kind: "plugin-error",
          severity: "warning",
          title: `플러그인 오류: ${plugin.name}`,
          message: plugin.error ?? "플러그인 정의(plugin.json)를 확인하세요.",
          href: "/admin/plugins",
        });
      } else if (plugin.status === "changed") {
        warnings.push({
          id: `plugin-changed:${plugin.id}`,
          kind: "plugin-changed",
          severity: "warning",
          title: `플러그인 재승인 필요: ${plugin.name}`,
          message: "승인한 뒤 플러그인 파일이 바뀌어 사용이 중지되었습니다. 변경 내용을 확인하고 다시 승인하세요.",
          href: "/admin/plugins",
        });
      }
    }
    return warnings;
  }
}
