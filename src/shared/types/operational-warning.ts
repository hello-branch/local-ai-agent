/**
 * 운영 경고 (관리자 대시보드 상단에 보여 주는 "지금 손봐야 할 것" 목록)
 * =============================================================================
 * GET /api/admin/dashboard 응답의 warnings 항목. 서버·클라이언트가 같은 타입을 쓴다.
 * 이미 다른 서비스가 알고 있는 상태만 모아 보여 주며, 경고를 위해 따로 검사를 돌리지 않는다.
 */

/** 경고 종류 */
export type OperationalWarningKind = "config-file" | "restart-required" | "plugin-changed" | "plugin-error";

export interface OperationalWarning {
  /** 화면 목록의 key로 쓰는 고유 ID */
  id: string;
  kind: OperationalWarningKind;
  /** error: 기능이 의도와 다르게 동작 중 / warning: 확인 필요 */
  severity: "error" | "warning";
  /** 한 줄 제목 */
  title: string;
  /** 원인 메시지 (설정 파일 오류는 줄·열 위치 포함) */
  message: string;
  /** 관련 파일 경로 (설정 파일 오류일 때) */
  filePath?: string;
  /** 현재 동작 상태 안내 (예: "마지막 정상 설정으로 동작 중") */
  status?: string;
  /** 해결할 수 있는 관리 화면 링크 */
  href?: string;
}
