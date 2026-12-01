/**
 * 텍스트 길이 제한 도우미
 * =============================================================================
 * Tool 결과가 너무 길면 컨텍스트를 낭비하므로 앞부분만 남기고 안내 문구를 붙인다.
 * (ToolService의 tools.maxOutputChars, run_shell의 shell.maxOutputChars에서 사용)
 */
export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…(결과가 길어 ${maxChars}자까지만 표시했습니다. 범위를 좁혀 다시 요청하세요. 전체 ${text.length}자)`;
}
