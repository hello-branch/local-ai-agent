/**
 * 표 데이터 읽기 도우미 (table.mjs)
 * =============================================================================
 * ※ xlsx-export, chart-image 플러그인에 같은 파일이 들어 있다(폴더 단위 무결성 해시 때문). 고치면 둘 다 반영.
 *
 * 입력 세 가지 중 하나를 표(columns + rows)로 바꾼다.
 *   - sourcePath : 작업 폴더의 CSV / TSV / TXT / JSON 파일
 *   - dataJson   : JSON 문자열
 *                  [{"지역":"서울","매출":100}, …]            객체 배열
 *                  [["지역","매출"],["서울",100], …]          배열의 배열 (첫 행 = 머리글)
 *                  {"columns":["지역","매출"],"rows":[["서울",100]]}
 *   - csvText    : CSV 문자열 (첫 행 = 머리글)
 *
 * 셀 값은 문자열이면 숫자·백분율·날짜를 알아서 판별한다.
 *   "1,234" → 1234 / "12.5%" → 0.125(백분율) / "2026-03-01", "2026.03.01" → 날짜
 *   "00123"처럼 앞자리 0이 있는 값(코드·사번)은 숫자로 바꾸지 않는다.
 */
import path from "node:path";
import { PluginError, readTextFile, resolveInputFile } from "./plugin-io.mjs";

/** 읽을 수 있는 최대 행 수 */
export const MAX_ROWS = 100_000;
/** 최대 열 수 */
export const MAX_COLUMNS = 200;
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;

/** 구분자 자동 판별: 첫 줄(따옴표 밖)에서 가장 많이 나온 구분자 */
function detectDelimiter(text) {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const counts = { "\t": 0, ",": 0, ";": 0, "|": 0 };
  let quoted = false;
  for (const ch of firstLine) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch in counts) counts[ch] += 1;
  }
  const [best, count] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return count > 0 ? best : ",";
}

/** CSV 파서 (RFC 4180: 따옴표 안의 구분자·줄바꿈·"" 처리) */
export function parseCsv(text, delimiter = detectDelimiter(text)) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === "") quoted = true;
    else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (rows.length > MAX_ROWS + 1) break;
    } else field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  // 완전히 빈 줄 제거
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

/**
 * 문자열 셀 → 값
 * @returns {{ value: string|number|Date|boolean|null, format?: "integer"|"decimal"|"percent"|"date" }}
 */
export function inferCell(raw) {
  if (raw === null || raw === undefined) return { value: null };
  if (typeof raw === "number") return Number.isFinite(raw) ? { value: raw, format: Number.isInteger(raw) ? "integer" : "decimal" } : { value: null };
  if (typeof raw === "boolean") return { value: raw };
  const text = String(raw).trim();
  if (text === "") return { value: null };

  // 숫자: 1234 / -1,234.5 / +0.5  (앞자리 0이 붙은 코드값 "00123"은 제외)
  const numeric = /^[-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.exec(text);
  if (numeric && !/^[-+]?0\d/.test(text)) {
    const value = Number(text.replace(/,/g, ""));
    if (Number.isFinite(value) && Math.abs(value) < 1e15) return { value, format: numeric[3] ? "decimal" : "integer" };
  }
  // 백분율
  const percent = /^([-+]?\d+(\.\d+)?)\s?%$/.exec(text);
  if (percent) return { value: Number(percent[1]) / 100, format: "percent" };
  // 날짜 (YYYY-MM-DD, YYYY.MM.DD, YYYY/MM/DD, "2026. 3. 1." 공문서 표기 포함)
  const date = /^(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})\.?$/.exec(text);
  if (date) {
    const d = new Date(Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3])));
    if (d.getUTCMonth() === Number(date[2]) - 1 && d.getUTCDate() === Number(date[3])) return { value: d, format: "date" };
  }
  return { value: text };
}

/** JSON 값 → 표 */
function tableFromJson(data) {
  if (data && !Array.isArray(data) && typeof data === "object") {
    if (Array.isArray(data.columns) && Array.isArray(data.rows)) {
      return { columns: data.columns.map(String), rows: data.rows.map((r) => (Array.isArray(r) ? r : data.columns.map((c) => r?.[c]))) };
    }
    if (Array.isArray(data.data)) return tableFromJson(data.data);
    if (Array.isArray(data.rows)) return tableFromJson(data.rows);
  }
  if (!Array.isArray(data) || data.length === 0) throw new PluginError("데이터가 비어 있거나 표 형식이 아닙니다.");
  if (Array.isArray(data[0])) return { columns: data[0].map((c) => String(c ?? "")), rows: data.slice(1) };
  if (typeof data[0] === "object" && data[0] !== null) {
    // 모든 행의 키를 처음 나온 순서대로 모아 열로 쓴다.
    const columns = [];
    const seen = new Set();
    for (const item of data.slice(0, MAX_ROWS)) {
      for (const key of Object.keys(item ?? {})) {
        if (!seen.has(key)) {
          seen.add(key);
          columns.push(key);
        }
      }
    }
    return { columns, rows: data.map((item) => columns.map((c) => item?.[c] ?? null)) };
  }
  // 값만 있는 배열 → 한 열짜리 표
  return { columns: ["값"], rows: data.map((v) => [v]) };
}

function parseJsonText(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new PluginError(`${label}가 올바른 JSON이 아닙니다: ${error.message}`);
  }
}

/**
 * 입력 → 표 { columns, rows(값 객체 배열의 배열), sourceLabel }
 * rows의 각 셀은 inferCell 결과({ value, format })다.
 */
export function loadTable(input) {
  const given = ["sourcePath", "dataJson", "csvText"].filter((k) => typeof input[k] === "string" && input[k].trim() !== "");
  if (given.length === 0) throw new PluginError("데이터를 주세요: sourcePath(작업 폴더의 CSV·JSON 파일), dataJson(JSON 문자열), csvText(CSV 문자열) 중 하나.");
  if (given.length > 1) throw new PluginError(`데이터는 하나만 주세요(받은 값: ${given.join(", ")}).`);

  let table;
  let sourceLabel;
  if (given[0] === "sourcePath") {
    const absolute = resolveInputFile(input.sourcePath, "원본 데이터", MAX_SOURCE_BYTES);
    const ext = path.extname(absolute).toLowerCase();
    const text = readTextFile(absolute);
    if (ext === ".json") table = tableFromJson(parseJsonText(text, "JSON 파일"));
    else if ([".csv", ".tsv", ".txt"].includes(ext)) {
      const rows = parseCsv(text, ext === ".tsv" ? "\t" : undefined);
      table = { columns: rows[0] ?? [], rows: rows.slice(1) };
    } else {
      throw new PluginError(`지원하지 않는 데이터 형식입니다(${ext}). CSV·TSV·JSON 파일을 쓰거나, 엑셀·Parquet은 query_data로 조회한 결과를 dataJson으로 넘기세요.`);
    }
    sourceLabel = input.sourcePath;
  } else if (given[0] === "dataJson") {
    table = tableFromJson(parseJsonText(input.dataJson, "dataJson"));
    sourceLabel = "dataJson";
  } else {
    const rows = parseCsv(input.csvText);
    table = { columns: rows[0] ?? [], rows: rows.slice(1) };
    sourceLabel = "csvText";
  }

  if (table.columns.length === 0) throw new PluginError("머리글(열 이름)이 없습니다. 첫 행에 열 이름을 넣으세요.");
  if (table.columns.length > MAX_COLUMNS) throw new PluginError(`열이 너무 많습니다(최대 ${MAX_COLUMNS}개).`);
  if (table.rows.length > MAX_ROWS) throw new PluginError(`행이 너무 많습니다(최대 ${MAX_ROWS.toLocaleString("ko-KR")}행).`);

  // 빈 열 이름은 "열1"처럼 채우고, 같은 이름은 "_2"를 붙여 구분한다.
  const used = new Map();
  const columns = table.columns.map((name, i) => {
    const base = String(name ?? "").trim() || `열${i + 1}`;
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return n === 1 ? base : `${base}_${n}`;
  });
  const rows = table.rows.map((row) => columns.map((_, i) => inferCell(Array.isArray(row) ? row[i] : null)));
  return { columns, rows, sourceLabel };
}

/** 열이 숫자 열인지 (빈 값을 뺀 모든 값이 숫자) */
export function isNumericColumn(rows, index) {
  let any = false;
  for (const row of rows) {
    const v = row[index]?.value;
    if (v === null || v === undefined) continue;
    if (typeof v !== "number") return false;
    any = true;
  }
  return any;
}
