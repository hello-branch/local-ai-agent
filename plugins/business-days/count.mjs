/**
 * 예제 플러그인: 영업일 계산 (count_business_days)
 * =============================================================================
 * 플러그인 실행 규약
 *   - 입력: 표준입력으로 인자 JSON 한 줄 (예: {"from":"2026-03-01","to":"2026-03-31","includeStart":true})
 *   - 출력: 표준출력으로 결과 텍스트 (모델이 그대로 읽는다 – 한국어로 간결하게)
 *   - 오류: 표준오류에 이유를 쓰고 0이 아닌 종료 코드로 끝낸다 → Agent가 오류 내용을 모델에게 전달
 *   - 환경변수: LAA_USER(요청한 사용자 아이디), LAA_WORKSPACE(사용자 작업 폴더)
 *
 * 공휴일은 같은 폴더의 holidays.json에서 읽는다. 설날·추석·대체공휴일처럼 해마다 바뀌는 날은
 * 관리자가 직접 추가해야 한다. ※ 파일을 고치면 무결성 해시가 바뀌어 관리 화면에서 다시 승인해야 한다.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** 표준입력 전체 읽기 */
function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

/** YYYY-MM-DD → UTC 자정 Date (시간대 영향 없이 날짜만 계산) */
function parseDate(text, label) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text ?? "");
  if (!match) throw new Error(`${label} 날짜 형식이 올바르지 않습니다(YYYY-MM-DD): ${text}`);
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (date.toISOString().slice(0, 10) !== text) throw new Error(`${label} 날짜가 존재하지 않습니다: ${text}`);
  return date;
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

try {
  const input = JSON.parse((await readStdin()) || "{}");
  const from = parseDate(input.from, "시작일");
  const to = parseDate(input.to, "종료일");
  if (to < from) fail("종료일이 시작일보다 앞섭니다.");
  const days = (to - from) / 86_400_000;
  if (days > 3_660) fail("기간은 10년 이내로 지정하세요.");

  const holidayFile = path.join(here, "holidays.json");
  const holidays = fs.existsSync(holidayFile) ? JSON.parse(fs.readFileSync(holidayFile, "utf8")) : { fixed: {}, dates: {} };
  /** 날짜 → 공휴일 이름 (fixed: 매년 같은 MM-DD, dates: 특정 날짜) */
  const holidayName = (iso) => holidays.dates?.[iso] ?? holidays.fixed?.[iso.slice(5)] ?? null;

  let count = 0;
  const skipped = [];
  const start = input.includeStart === false ? 1 : 0;
  for (let i = start; i <= days; i += 1) {
    const date = new Date(from.getTime() + i * 86_400_000);
    const iso = date.toISOString().slice(0, 10);
    const weekday = date.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const name = holidayName(iso);
    if (name) {
      skipped.push(`${iso}(${name})`);
      continue;
    }
    count += 1;
  }

  const lines = [
    `기간: ${input.from} ~ ${input.to}${start === 1 ? " (시작일 제외)" : ""}`,
    `영업일 수: ${count}일 (토·일·공휴일 제외)`,
    skipped.length > 0 ? `제외한 평일 공휴일: ${skipped.join(", ")}` : "제외한 평일 공휴일: 없음",
    "참고: 설날·추석·대체공휴일은 holidays.json에 등록된 날짜만 반영됩니다.",
  ];
  process.stdout.write(lines.join("\n"));
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
