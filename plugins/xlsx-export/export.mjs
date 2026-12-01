/**
 * 엑셀 내보내기 플러그인 (export_to_excel)
 * =============================================================================
 * 표 데이터(CSV·JSON 파일, JSON 문자열, CSV 문자열)를 서식이 들어간 엑셀(.xlsx) 파일로
 * 작업 폴더에 저장한다. 파일을 만들므로 위험도는 moderate(웹 채팅에서 매번 승인)이다.
 *
 * 서식
 *   - 제목 행(선택), 머리글 굵게·배경색·가운데 정렬, 머리글 아래 틀 고정, 자동 필터
 *   - 숫자 천 단위 구분(#,##0), 소수 2자리, 백분율(0.0%), 날짜(yyyy-mm-dd)
 *   - 열 너비 자동(한글은 2칸으로 계산), 합계 행(선택: 숫자 열 SUM 수식)
 *
 * 라이브러리: 앱에 포함된 exceljs(MIT)를 LAA_NODE_MODULES에서 불러온다.
 * 입력(JSON): { outputPath, sourcePath? | dataJson? | csvText?, sheetName?, title?, totalRow?, overwrite? }
 */
import fs from "node:fs";
import path from "node:path";
import { displayPath, loadAppModule, PluginError, prepareOutput, resolveInWorkspace, runPlugin } from "./lib/plugin-io.mjs";
import { isNumericColumn, loadTable } from "./lib/table.mjs";

/** 셀 서식 */
const NUMBER_FORMATS = {
  integer: "#,##0",
  decimal: "#,##0.00",
  percent: "0.0%",
  date: "yyyy-mm-dd",
};

/** 화면 표시 폭 (한글·전각 문자는 2칸) */
function displayWidth(text) {
  let width = 0;
  for (const ch of text) width += /[ᄀ-ᇿ　-鿿가-힯＀-￯]/.test(ch) ? 2 : 1;
  return width;
}

/** 셀 값 → 너비 계산용 문자열 */
function cellText(cell) {
  if (cell.value === null || cell.value === undefined) return "";
  if (cell.value instanceof Date) return "2026-01-01";
  if (cell.format === "integer") return cell.value.toLocaleString("en-US");
  if (cell.format === "decimal") return cell.value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (cell.format === "percent") return `${(cell.value * 100).toFixed(1)}%`;
  return String(cell.value);
}

/** 엑셀 시트 이름 규칙: []:*?/\ 금지, 31자 이하 */
function sanitizeSheetName(name) {
  const cleaned = (name ?? "").replace(/[[\]:*?/\\]/g, " ").trim().slice(0, 31);
  return cleaned || "데이터";
}

/** 열 번호 → 엑셀 열 문자 (1 → A, 27 → AA) */
function columnLetter(n) {
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

async function main(input) {
  if (typeof input.outputPath !== "string" || !input.outputPath.trim()) {
    throw new PluginError("outputPath(저장할 파일 경로, 예: 결과/매출요약.xlsx)를 입력하세요.");
  }
  // 저장 경로를 먼저 검사해 데이터를 다 읽은 뒤 실패하는 일을 줄인다.
  resolveInWorkspace(input.outputPath, "저장");
  const table = loadTable(input);
  const { columns, rows } = table;

  const ExcelJS = await loadAppModule("exceljs");
  const Workbook = ExcelJS.Workbook ?? ExcelJS.default?.Workbook;
  if (!Workbook) throw new PluginError("exceljs 라이브러리 형식이 예상과 다릅니다.");

  const workbook = new Workbook();
  workbook.creator = "로컬 AI Agent";
  workbook.created = new Date();
  const sheetName = sanitizeSheetName(input.sheetName);
  const sheet = workbook.addWorksheet(sheetName);

  // 1) 제목 행 (선택)
  let headerRowNo = 1;
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (title) {
    sheet.getCell(1, 1).value = title;
    sheet.getCell(1, 1).font = { bold: true, size: 14 };
    if (columns.length > 1) sheet.mergeCells(1, 1, 1, columns.length);
    sheet.getRow(1).height = 24;
    headerRowNo = 3; // 제목과 표 사이 한 줄 띄움
  }

  // 2) 머리글
  const thin = { style: "thin", color: { argb: "FFBFBFBF" } };
  const headerRow = sheet.getRow(headerRowNo);
  columns.forEach((name, i) => {
    const cell = headerRow.getCell(i + 1);
    cell.value = name;
    cell.font = { bold: true };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF2F2F2" } };
    cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    cell.border = { top: thin, left: thin, right: thin, bottom: { style: "thin", color: { argb: "FF808080" } } };
  });
  headerRow.height = 20;

  // 3) 데이터 – 숫자 열은 열 전체에 같은 서식(소수가 하나라도 있으면 소수 2자리)
  const columnFormats = columns.map((_, i) => {
    const formats = new Set(rows.map((row) => row[i]?.format).filter((f) => f && f !== "date"));
    if (formats.size === 0) return null;
    if (formats.size === 1) return [...formats][0];
    return formats.has("decimal") || formats.has("percent") ? "decimal" : "integer";
  });
  rows.forEach((row, r) => {
    const excelRow = sheet.getRow(headerRowNo + 1 + r);
    row.forEach((cell, c) => {
      const target = excelRow.getCell(c + 1);
      target.value = cell.value;
      const format = cell.format === "date" ? "date" : typeof cell.value === "number" ? (columnFormats[c] ?? cell.format) : null;
      if (format) target.numFmt = NUMBER_FORMATS[format];
      target.border = { top: thin, left: thin, right: thin, bottom: thin };
    });
  });

  // 4) 합계 행 (선택): 숫자 열에 SUM 수식, 첫 열에 "합계"
  const numericColumns = columns.map((_, i) => isNumericColumn(rows, i));
  const firstDataRow = headerRowNo + 1;
  const lastDataRow = headerRowNo + rows.length;
  let totalAdded = false;
  if (input.totalRow === true && rows.length > 0 && numericColumns.some(Boolean)) {
    const totalRow = sheet.getRow(lastDataRow + 1);
    columns.forEach((_, i) => {
      const cell = totalRow.getCell(i + 1);
      // 백분율 열은 합계가 의미 없으므로 비운다.
      const percentColumn = rows.some((row) => row[i]?.format === "percent");
      if (numericColumns[i] && !percentColumn && i > 0) {
        const letter = columnLetter(i + 1);
        cell.value = { formula: `SUM(${letter}${firstDataRow}:${letter}${lastDataRow})` };
        cell.numFmt = NUMBER_FORMATS[columnFormats[i] ?? "integer"];
      }
      cell.font = { bold: true };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF2F2F2" } };
      cell.border = { top: { style: "thin", color: { argb: "FF808080" } }, left: thin, right: thin, bottom: thin };
    });
    totalRow.getCell(1).value = "합계";
    totalAdded = true;
  }

  // 5) 열 너비 (앞 1,000행 기준), 틀 고정, 자동 필터
  columns.forEach((name, i) => {
    let width = displayWidth(name);
    for (const row of rows.slice(0, 1_000)) width = Math.max(width, displayWidth(cellText(row[i])));
    sheet.getColumn(i + 1).width = Math.min(Math.max(width + 2, 6), 60);
  });
  sheet.views = [{ state: "frozen", ySplit: headerRowNo, xSplit: 0 }];
  if (rows.length > 0) sheet.autoFilter = { from: { row: headerRowNo, column: 1 }, to: { row: lastDataRow, column: columns.length } };

  // 6) 저장
  const requested = resolveInWorkspace(input.outputPath, "저장");
  const target = prepareOutput(input.outputPath, { allowedExtensions: [".xlsx"], defaultExtension: ".xlsx", overwrite: input.overwrite === true });
  await workbook.xlsx.writeFile(target);
  const size = fs.statSync(target).size;

  const kinds = (format) => columns.filter((_, i) => rows.some((row) => row[i]?.format === format));
  const numberCols = columns.filter((_, i) => numericColumns[i]);
  const dateCols = kinds("date");
  // 확장자를 붙인 요청 경로와 실제 저장 경로가 다르면 "이름 (2).xlsx"처럼 새 이름으로 저장된 것
  const wanted = requested.toLowerCase().endsWith(".xlsx") ? requested : `${requested}.xlsx`;
  const renamed = path.resolve(target) !== path.resolve(wanted);
  return [
    `엑셀 파일을 저장했습니다: ${displayPath(target)} (${(size / 1024).toFixed(1)}KB)`,
    renamed ? "- 같은 이름의 파일이 있어 새 이름으로 저장했습니다(덮어쓰려면 overwrite: true)." : null,
    `- 시트: ${sheetName} · ${rows.length.toLocaleString("ko-KR")}행 × ${columns.length}열${title ? ` · 제목 "${title}"` : ""}${totalAdded ? " · 합계 행 포함" : ""}`,
    `- 열: ${columns.join(", ")}`,
    numberCols.length ? `- 숫자 서식 적용: ${numberCols.join(", ")}` : null,
    dateCols.length ? `- 날짜 서식 적용: ${dateCols.join(", ")}` : null,
    `- 원본 데이터: ${table.sourceLabel}`,
  ]
    .filter(Boolean)
    .join("\n");
}

await runPlugin(main);
