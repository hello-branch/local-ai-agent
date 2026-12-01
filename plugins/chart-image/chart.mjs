/**
 * 차트 이미지 플러그인 (render_chart)
 * =============================================================================
 * 데이터로 막대·선·원 그래프를 그려 작업 폴더에 PNG 또는 SVG 파일로 저장한다.
 * 보고서(한글·Word·PowerPoint)에 바로 넣을 수 있게 흰 배경의 정적 이미지로 만든다.
 * 파일을 만들므로 위험도는 moderate(웹 채팅에서 매번 승인)이다.
 *
 * 데이터 입력 (셋 중 하나)
 *   1) labels + values (+ seriesName)            : 계열 하나
 *   2) labels + seriesJson                       : 여러 계열 [{"name":"2025","values":[…]}, …]
 *   3) sourcePath | dataJson | csvText + labelColumn + valueColumns : 표에서 열을 골라 그리기
 *
 * 디자인 규칙 (dataviz 참조 팔레트·표시 규격)
 *   - 계열 색은 정해진 순서로만 배정(최대 8개), 9번째 계열은 받지 않는다(원 그래프는 "기타"로 묶음)
 *   - 선 2px, 표식 지름 8px + 흰 테두리 2px, 막대 끝 4px 둥글게(기준선 쪽은 각지게), 막대 사이 2px 간격
 *   - 눈금선은 연한 회색 1px 실선, 글자는 본문 색(계열 색으로 글자를 칠하지 않음)
 *   - 계열이 2개 이상이면 범례를 항상 표시, 1개면 범례 없이 제목으로 설명
 *   - 값 표시는 선택적으로(막대 1계열 15개 이하는 전부, 선 그래프는 최댓값·마지막 값)
 *
 * PNG는 앱에 포함된 @napi-rs/canvas(MIT)로 그린다. 불러올 수 없으면 SVG로 저장하고 알려 준다.
 */
import fs from "node:fs";
import path from "node:path";
import { displayPath, loadAppModule, PluginError, prepareOutput, resolveInWorkspace, runPlugin } from "./lib/plugin-io.mjs";
import { drawOnCanvas, textWidth, toSvg } from "./lib/render.mjs";
import { loadTable } from "./lib/table.mjs";

/** 계열 색 (참조 팔레트 밝은 배경용, 이 순서로만 배정) */
const SERIES_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const OTHER_COLOR = "#9e9e9e";
const COLORS = {
  surface: "#ffffff",
  text: "#191919",
  textSecondary: "#666666",
  grid: "#e6e6e6",
  axis: "#bdbdbd",
};
const MAX_SERIES = SERIES_COLORS.length;
const MAX_CATEGORIES = { bar: 60, line: 500, pie: 200 };

// -----------------------------------------------------------------------------
// 입력 → 차트 데이터 { labels: string[], series: [{ name, values: (number|null)[] }] }
// -----------------------------------------------------------------------------

function toNumber(value, where) {
  if (value === null || value === undefined || value === "") return null;
  const num = typeof value === "number" ? value : Number(String(value).replace(/,/g, "").replace(/%$/, ""));
  if (!Number.isFinite(num)) throw new PluginError(`숫자가 아닌 값이 있습니다(${where}): ${value}`);
  return num;
}

function chartDataFromInput(input) {
  const hasTable = ["sourcePath", "dataJson", "csvText"].some((k) => typeof input[k] === "string" && input[k].trim());
  // 3) 표에서 열 고르기
  if (hasTable) {
    const table = loadTable(input);
    const findColumn = (name, label) => {
      const index = table.columns.findIndex((c) => c === name || c.trim() === String(name).trim());
      if (index < 0) throw new PluginError(`${label} '${name}'이(가) 표에 없습니다. 열 목록: ${table.columns.join(", ")}`);
      return index;
    };
    const labelIndex = input.labelColumn ? findColumn(input.labelColumn, "labelColumn") : 0;
    let valueIndexes = Array.isArray(input.valueColumns) && input.valueColumns.length > 0
      ? input.valueColumns.map((c) => findColumn(c, "valueColumns"))
      : table.columns.map((_, i) => i).filter((i) => i !== labelIndex && table.rows.some((r) => typeof r[i]?.value === "number"));
    if (valueIndexes.length === 0) throw new PluginError("그릴 숫자 열이 없습니다. valueColumns로 숫자 열을 지정하세요.");
    if (valueIndexes.length > MAX_SERIES) valueIndexes = valueIndexes.slice(0, MAX_SERIES);
    const labels = table.rows.map((r) => {
      const v = r[labelIndex]?.value;
      return v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? "");
    });
    const series = valueIndexes.map((i) => ({
      name: table.columns[i],
      values: table.rows.map((r, k) => {
        const v = r[i]?.value;
        if (v === null || v === undefined) return null;
        if (typeof v !== "number") throw new PluginError(`'${table.columns[i]}' 열 ${k + 1}번째 값이 숫자가 아닙니다: ${v}`);
        return r[i]?.format === "percent" ? v * 100 : v;
      }),
    }));
    return { labels, series, source: table.sourceLabel };
  }

  // 1)·2) labels + values / seriesJson
  if (!Array.isArray(input.labels) || input.labels.length === 0) {
    throw new PluginError("데이터를 주세요: labels+values, labels+seriesJson, 또는 sourcePath/dataJson/csvText(+labelColumn, valueColumns) 중 하나.");
  }
  const labels = input.labels.map((l) => String(l));
  let series;
  if (typeof input.seriesJson === "string" && input.seriesJson.trim()) {
    let parsed;
    try {
      parsed = JSON.parse(input.seriesJson);
    } catch (error) {
      throw new PluginError(`seriesJson이 올바른 JSON이 아닙니다: ${error.message}`);
    }
    if (!Array.isArray(parsed) || parsed.length === 0) throw new PluginError('seriesJson은 [{"name":"계열","values":[…]}] 형식의 배열이어야 합니다.');
    series = parsed.map((s, i) => ({
      name: String(s?.name ?? `계열${i + 1}`),
      values: (Array.isArray(s?.values) ? s.values : []).map((v, k) => toNumber(v, `${s?.name ?? i + 1} ${k + 1}번째`)),
    }));
  } else if (Array.isArray(input.values)) {
    series = [{ name: String(input.seriesName ?? "값"), values: input.values.map((v, k) => toNumber(v, `values ${k + 1}번째`)) }];
  } else {
    throw new PluginError("values(숫자 배열) 또는 seriesJson을 함께 주세요.");
  }
  for (const s of series) {
    if (s.values.length !== labels.length) {
      throw new PluginError(`'${s.name}' 계열의 값 개수(${s.values.length})가 labels 개수(${labels.length})와 다릅니다.`);
    }
  }
  return { labels, series, source: "입력값" };
}

// -----------------------------------------------------------------------------
// 눈금·숫자 표기
// -----------------------------------------------------------------------------

/** 보기 좋은 눈금 간격 (1·2·2.5·5·10 × 10^n) */
function niceScale(min, max, targetTicks = 5) {
  if (min === max) {
    const pad = Math.abs(min) || 1;
    min -= pad;
    max += pad;
  }
  const raw = (max - min) / targetTicks;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ?? 10 * magnitude;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v / step) * step);
  return { min: lo, max: hi, ticks, step };
}

/** 숫자 표기: 천 단위 구분, 1억 이상은 "1.5억" */
function formatNumber(value, step = 1) {
  const abs = Math.abs(value);
  if (abs >= 1e8) return `${(value / 1e8).toLocaleString("ko-KR", { maximumFractionDigits: 2 })}억`;
  const digits = step < 1 ? Math.min(4, Math.ceil(-Math.log10(step))) : 0;
  return value.toLocaleString("ko-KR", { maximumFractionDigits: Math.max(digits, abs < 10 && !Number.isInteger(value) ? 2 : digits) });
}

function clipText(text, size, maxWidth) {
  if (textWidth(text, size) <= maxWidth) return text;
  let s = text;
  while (s.length > 1 && textWidth(`${s}…`, size) > maxWidth) s = s.slice(0, -1);
  return `${s}…`;
}

// -----------------------------------------------------------------------------
// 장면(scene) 만들기
// -----------------------------------------------------------------------------

const PAD = 24;

/** 제목·범례 등 위쪽 영역 → 다음 y 위치 */
function drawHeader(items, { width, title, legend }) {
  let y = PAD;
  if (title) {
    items.push({ type: "text", x: PAD, y: y + 11, text: clipText(title, 20, width - PAD * 2), size: 20, color: COLORS.text, weight: "bold" });
    y += 36;
  }
  if (legend && legend.length > 0) {
    let x = PAD;
    const rowHeight = 22;
    for (const item of legend) {
      const w = 12 + 6 + textWidth(item.name, 13) + 20;
      if (x + w > width - PAD && x > PAD) {
        x = PAD;
        y += rowHeight;
      }
      if (item.kind === "line") {
        items.push({ type: "line", x1: x, y1: y + 9, x2: x + 14, y2: y + 9, stroke: item.color, width: 2 });
        items.push({ type: "circle", cx: x + 7, cy: y + 9, r: 4, fill: item.color, stroke: COLORS.surface, width: 2 });
      } else {
        items.push({ type: "path", d: roundedRect(x, y + 3, 12, 12, 3), fill: item.color });
      }
      items.push({ type: "text", x: x + 18, y: y + 9, text: item.name, size: 13, color: COLORS.text });
      x += w;
    }
    y += rowHeight + 8;
  }
  return y;
}

function roundedRect(x, y, w, h, r) {
  return [
    ["M", x + r, y],
    ["L", x + w - r, y],
    ["Q", x + w, y, x + w, y + r],
    ["L", x + w, y + h - r],
    ["Q", x + w, y + h, x + w - r, y + h],
    ["L", x + r, y + h],
    ["Q", x, y + h, x, y + h - r],
    ["L", x, y + r],
    ["Q", x, y, x + r, y],
    ["Z"],
  ];
}

/** 막대: 값 쪽 끝만 4px 둥글게, 기준선 쪽은 각지게 */
function barPath(x, w, baseY, valueY) {
  const h = Math.abs(baseY - valueY);
  const r = Math.min(4, w / 2, h);
  if (valueY <= baseY) {
    return [["M", x, baseY], ["L", x, valueY + r], ["Q", x, valueY, x + r, valueY], ["L", x + w - r, valueY], ["Q", x + w, valueY, x + w, valueY + r], ["L", x + w, baseY], ["Z"]];
  }
  return [["M", x, baseY], ["L", x, valueY - r], ["Q", x, valueY, x + r, valueY], ["L", x + w - r, valueY], ["Q", x + w, valueY, x + w, valueY - r], ["L", x + w, baseY], ["Z"]];
}

/** 막대·선 그래프 */
function buildCartesian(kind, data, options) {
  const { width, height, title, xLabel, yLabel, showValues } = options;
  const { labels, series } = data;
  const items = [];
  const multi = series.length > 1;
  const top0 = drawHeader(items, {
    width,
    title,
    legend: multi ? series.map((s, i) => ({ name: s.name, color: SERIES_COLORS[i], kind })) : null,
  });

  // 단위 표시 (y축 위, 가로 글자)
  let top = top0;
  if (yLabel) {
    items.push({ type: "text", x: PAD, y: top + 6, text: yLabel, size: 12, color: COLORS.textSecondary });
    top += 22;
  }

  // 값 범위 (막대는 0을 반드시 포함, 선은 0이 가까우면 포함)
  const all = series.flatMap((s) => s.values).filter((v) => v !== null);
  if (all.length === 0) throw new PluginError("그릴 값이 없습니다(모두 빈 값).");
  let lo = Math.min(...all);
  let hi = Math.max(...all);
  if (kind === "bar" || (lo >= 0 && lo < hi * 0.5) || (hi <= 0 && hi > lo * 0.5)) {
    lo = Math.min(lo, 0);
    hi = Math.max(hi, 0);
  }
  const scale = niceScale(lo, hi);
  const tickLabels = scale.ticks.map((t) => formatNumber(t, scale.step));
  let left = PAD + Math.max(...tickLabels.map((t) => textWidth(t, 12))) + 10;
  const right = width - PAD;
  const n = labels.length;

  // x축 글자: 들어가면 가로, 안 들어가면 45도 기울이고 필요하면 건너뛰기
  const fontX = 12;
  const maxLabelW = Math.max(...labels.map((l) => textWidth(l, fontX)));
  const rotate = maxLabelW > ((right - left) / n) * 0.92;
  const shown = rotate ? labels.map((l) => clipText(l, fontX, 120)) : labels;
  if (rotate) {
    // 45도 기울인 첫 글자가 왼쪽 밖으로 나가지 않도록 여백을 확보한다.
    const firstExtent = textWidth(shown[0], fontX) * 0.71;
    const firstBand = (right - left) / n;
    left = Math.max(left, PAD + firstExtent - firstBand / 2);
  }
  const plotW = right - left;
  const band = plotW / n;
  const rotatedH = rotate ? Math.min(Math.max(...shown.map((l) => textWidth(l, fontX))) * 0.71 + 10, 100) : 0;
  const every = rotate ? Math.max(1, Math.ceil((fontX * 1.5) / band)) : 1;
  const bottomAxis = rotate ? rotatedH + 10 : 26;
  const bottom = height - PAD - (xLabel ? 22 : 0) - bottomAxis;
  if (bottom - top < 80) throw new PluginError("그림 크기에 비해 제목·범례·글자가 너무 많습니다. height를 늘리세요.");

  const yOf = (v) => bottom - ((v - scale.min) / (scale.max - scale.min)) * (bottom - top);
  const baseY = yOf(Math.min(Math.max(0, scale.min), scale.max));

  // 눈금선 + y축 글자
  scale.ticks.forEach((t, i) => {
    const y = yOf(t);
    items.push({ type: "line", x1: left, y1: y, x2: right, y2: y, stroke: t === 0 ? COLORS.axis : COLORS.grid, width: 1 });
    items.push({ type: "text", x: left - 8, y, text: tickLabels[i], size: 12, color: COLORS.textSecondary, anchor: "end" });
  });

  // x축 글자
  shown.forEach((label, i) => {
    if (i % every !== 0) return;
    const cx = left + band * (i + 0.5);
    if (rotate) items.push({ type: "text", x: cx, y: bottom + 10, text: label, size: fontX, color: COLORS.textSecondary, anchor: "end", rotate: -45 });
    else items.push({ type: "text", x: cx, y: bottom + 14, text: label, size: fontX, color: COLORS.textSecondary, anchor: "middle" });
  });
  if (xLabel) items.push({ type: "text", x: left + plotW / 2, y: height - PAD - 6, text: xLabel, size: 13, color: COLORS.textSecondary, anchor: "middle" });

  const valueLabels = [];
  if (kind === "bar") {
    // 막대 두께 상한: 그림 폭 1000px 기준 32px (나머지는 여백으로 둔다)
    const cap = Math.min(48, Math.max(16, Math.round((width / 1000) * 32)));
    const gap = multi ? 2 : 0;
    const barW = Math.max(2, Math.min(cap, (band * 0.72 - gap * (series.length - 1)) / series.length));
    const groupW = barW * series.length + gap * (series.length - 1);
    const labelAll = showValues ?? (!multi && n <= 15);
    series.forEach((s, si) => {
      s.values.forEach((v, i) => {
        if (v === null) return;
        const x = left + band * i + (band - groupW) / 2 + si * (barW + gap);
        const y = yOf(v);
        if (Math.abs(baseY - y) >= 0.5) items.push({ type: "path", d: barPath(x, barW, baseY, y), fill: SERIES_COLORS[si] });
        if (labelAll) {
          const text = formatNumber(v, scale.step);
          // 막대 폭보다 넓은 값은 여러 계열일 때 겹치므로 생략(표·범례·눈금이 대신 전달)
          if (!multi || textWidth(text, 11) <= barW + gap + 4) {
            valueLabels.push({ type: "text", x: x + barW / 2, y: v >= 0 ? y - 10 : y + 10, text, size: 11, color: COLORS.text, anchor: "middle" });
          }
        }
      });
    });
  } else {
    const markers = n <= 40;
    series.forEach((s, si) => {
      // 빈 값에서 선을 끊는다.
      let run = [];
      const flush = () => {
        if (run.length > 1) items.push({ type: "polyline", points: run, stroke: SERIES_COLORS[si], width: 2 });
        run = [];
      };
      s.values.forEach((v, i) => {
        if (v === null) return flush();
        run.push([left + band * (i + 0.5), yOf(v)]);
      });
      flush();
      s.values.forEach((v, i) => {
        if (v === null) return;
        const cx = left + band * (i + 0.5);
        const isLast = i === s.values.length - 1 || s.values.slice(i + 1).every((x) => x === null);
        if (markers || isLast) items.push({ type: "circle", cx, cy: yOf(v), r: 4, fill: SERIES_COLORS[si], stroke: COLORS.surface, width: 2 });
      });
      // 값 표시: showValues면 전부(40개 이하), 아니면 계열 1개일 때 최댓값과 마지막 값만
      const valid = s.values.map((v, i) => [v, i]).filter(([v]) => v !== null);
      const indexes = new Set();
      if (showValues === true && n <= 40) valid.forEach(([, i]) => indexes.add(i));
      else if (showValues !== false && !multi && valid.length > 0) {
        indexes.add(valid.reduce((a, b) => (b[0] > a[0] ? b : a))[1]);
        indexes.add(valid[valid.length - 1][1]);
      }
      for (const i of indexes) {
        const v = s.values[i];
        valueLabels.push({ type: "text", x: left + band * (i + 0.5), y: yOf(v) - 14, text: formatNumber(v, scale.step), size: 11, color: COLORS.text, anchor: "middle" });
      }
    });
  }
  // 값 글자는 도형 위에 그린다.
  items.push(...valueLabels);
  return items;
}

/** 원 그래프 (첫 계열만 사용, 9조각 이상은 "기타"로 묶음) */
function buildPie(data, options) {
  const { width, height, title, yLabel } = options;
  const s = data.series[0];
  let slices = data.labels.map((label, i) => ({ label, value: s.values[i] ?? 0 })).filter((x) => x.value !== 0);
  if (slices.some((x) => x.value < 0)) throw new PluginError("원 그래프에는 음수 값을 쓸 수 없습니다. 막대 그래프(chartType: bar)를 쓰세요.");
  if (slices.length === 0) throw new PluginError("원 그래프로 그릴 값이 없습니다(모두 0).");
  slices = slices.map((x, i) => ({ ...x, color: SERIES_COLORS[i] ?? null }));
  if (slices.length > MAX_SERIES) {
    // 큰 값 7개는 원래 색(입력 순서 기준)을 유지하고 나머지는 "기타"로
    const keep = new Set([...slices].sort((a, b) => b.value - a.value).slice(0, MAX_SERIES - 1));
    const kept = slices.filter((x) => keep.has(x)).map((x, i) => ({ ...x, color: SERIES_COLORS[i] }));
    const rest = slices.filter((x) => !keep.has(x));
    slices = [...kept, { label: `기타(${rest.length}개)`, value: rest.reduce((sum, x) => sum + x.value, 0), color: OTHER_COLOR }];
  }
  const total = slices.reduce((sum, x) => sum + x.value, 0);

  const items = [];
  let top = drawHeader(items, { width, title, legend: null });
  if (yLabel) {
    items.push({ type: "text", x: PAD, y: top + 6, text: yLabel, size: 12, color: COLORS.textSecondary });
    top += 22;
  }

  // 범례(이름 · 값 · 비율)는 오른쪽, 원은 왼쪽
  const legendLines = slices.map((x) => ({ ...x, text: `${x.label}  ${formatNumber(x.value)} (${((x.value / total) * 100).toFixed(1)}%)` }));
  const legendW = Math.min(Math.max(...legendLines.map((l) => textWidth(l.text, 13))) + 24, width * 0.45);
  const areaW = width - PAD * 2 - legendW - 24;
  const areaH = height - top - PAD;
  const r = Math.max(40, Math.min(areaW, areaH) / 2 - 4);
  const cx = PAD + areaW / 2;
  const cy = top + areaH / 2;

  let angle = -Math.PI / 2;
  const labels = [];
  for (const x of slices) {
    const sweep = (x.value / total) * Math.PI * 2;
    // 조각 사이 2px 흰 간격 = 배경색 테두리
    items.push({ type: "wedge", cx, cy, r, a0: angle, a1: angle + sweep, fill: x.color, stroke: COLORS.surface, width: 2 });
    // 비율 글자: 충분히 큰 조각(약 18도 이상)에만, 조각 안쪽에
    if (sweep > 0.32) {
      const mid = angle + sweep / 2;
      const hex = x.color.replace("#", "");
      const [rr, gg, bb] = [0, 2, 4].map((k) => parseInt(hex.slice(k, k + 2), 16) / 255);
      const luminance = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb;
      labels.push({
        type: "text",
        x: cx + Math.cos(mid) * r * 0.64,
        y: cy + Math.sin(mid) * r * 0.64,
        text: `${((x.value / total) * 100).toFixed(1)}%`,
        size: 13,
        weight: "bold",
        color: luminance > 0.55 ? COLORS.text : "#ffffff",
        anchor: "middle",
      });
    }
    angle += sweep;
  }
  items.push(...labels);

  // 범례
  const legendX = PAD + areaW + 24;
  const lineH = 24;
  let ly = cy - (legendLines.length * lineH) / 2 + lineH / 2;
  for (const l of legendLines) {
    items.push({ type: "path", d: roundedRect(legendX, ly - 6, 12, 12, 3), fill: l.color });
    items.push({ type: "text", x: legendX + 18, y: ly, text: clipText(l.text, 13, legendW - 18), size: 13, color: COLORS.text });
    ly += lineH;
  }
  return items;
}

// -----------------------------------------------------------------------------
// 진입점
// -----------------------------------------------------------------------------

async function main(input) {
  if (typeof input.outputPath !== "string" || !input.outputPath.trim()) {
    throw new PluginError("outputPath(저장할 파일 경로, 예: 결과/지역별_매출.png)를 입력하세요.");
  }
  resolveInWorkspace(input.outputPath, "저장");
  const kind = ["bar", "line", "pie"].includes(input.chartType) ? input.chartType : "bar";
  const width = Number.isInteger(input.width) ? Math.min(Math.max(input.width, 400), 3000) : 1000;
  const height = Number.isInteger(input.height) ? Math.min(Math.max(input.height, 300), 2000) : 600;
  const data = chartDataFromInput(input);

  if (data.labels.length === 0) throw new PluginError("그릴 항목(labels)이 없습니다.");
  if (data.labels.length > MAX_CATEGORIES[kind]) {
    throw new PluginError(`항목이 너무 많습니다(${data.labels.length}개, ${kind} 그래프 최대 ${MAX_CATEGORIES[kind]}개). 집계해서 항목 수를 줄이세요.`);
  }
  if (data.series.length > MAX_SERIES) {
    throw new PluginError(`계열은 최대 ${MAX_SERIES}개까지 그릴 수 있습니다(받은 계열 ${data.series.length}개). 주요 계열만 고르거나 그래프를 나누세요.`);
  }
  const note = [];
  if (kind === "pie" && data.series.length > 1) note.push(`원 그래프는 첫 계열('${data.series[0].name}')만 그렸습니다.`);

  const options = {
    width,
    height,
    title: typeof input.title === "string" ? input.title.trim() : "",
    xLabel: typeof input.xLabel === "string" ? input.xLabel.trim() : "",
    yLabel: typeof input.yLabel === "string" ? input.yLabel.trim() : "",
    showValues: typeof input.showValues === "boolean" ? input.showValues : undefined,
  };
  const items = kind === "pie" ? buildPie(data, options) : buildCartesian(kind, data, options);
  const scene = { width, height, background: COLORS.surface, items, title: options.title };

  // 저장 형식: 확장자로 결정 (.svg면 SVG, 그 밖은 PNG)
  const wantSvg = path.extname(input.outputPath).toLowerCase() === ".svg";
  let target;
  let format;
  if (!wantSvg) {
    let canvasModule = null;
    try {
      canvasModule = await loadAppModule("@napi-rs/canvas");
    } catch (error) {
      note.push(`PNG 라이브러리를 불러오지 못해 SVG로 저장했습니다(${error.message}).`);
    }
    if (canvasModule) {
      const scaleFactor = 2; // 보고서 인쇄용으로 2배 해상도
      const canvas = canvasModule.createCanvas(width * scaleFactor, height * scaleFactor);
      drawOnCanvas(canvas.getContext("2d"), scene, scaleFactor);
      target = prepareOutput(input.outputPath, { allowedExtensions: [".png"], defaultExtension: ".png", overwrite: input.overwrite === true });
      fs.writeFileSync(target, await canvas.encode("png"));
      format = `PNG ${width * scaleFactor}×${height * scaleFactor}px`;
    }
  }
  if (!target) {
    const svgPath = wantSvg ? input.outputPath : input.outputPath.replace(/\.[^./\\]+$/, "") + ".svg";
    target = prepareOutput(svgPath, { allowedExtensions: [".svg"], defaultExtension: ".svg", overwrite: input.overwrite === true });
    fs.writeFileSync(target, toSvg(scene), "utf8");
    format = `SVG ${width}×${height}`;
  }

  const kindLabel = { bar: "막대", line: "선", pie: "원" }[kind];
  const size = fs.statSync(target).size;
  return [
    `${kindLabel} 그래프를 저장했습니다: ${displayPath(target)} (${format}, ${(size / 1024).toFixed(1)}KB)`,
    `- 항목 ${data.labels.length}개 · 계열 ${kind === "pie" ? 1 : data.series.length}개: ${data.series.map((s) => s.name).join(", ")}`,
    options.title ? `- 제목: ${options.title}` : null,
    `- 데이터: ${data.source}`,
    ...note.map((x) => `- 참고: ${x}`),
  ]
    .filter(Boolean)
    .join("\n");
}

await runPlugin(main);
