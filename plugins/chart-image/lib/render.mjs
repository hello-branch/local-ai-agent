/**
 * 차트 장면(scene) 그리기 – SVG / PNG(Canvas) 공용
 * =============================================================================
 * 차트 배치 코드는 "도형 목록(scene)"만 만들고, 실제 그리기는 두 가지 방식으로 한다.
 *   - toSvg(scene)            : SVG 문자열 (라이브러리 없음, 확대해도 선명, 브라우저·Office에서 열림)
 *   - drawOnCanvas(ctx, scene) : @napi-rs/canvas로 PNG 만들기 (한글·HWP 문서에 넣기 좋음)
 *
 * 도형 종류
 *   { type: "rect", x, y, w, h, fill }
 *   { type: "path", d: [["M",x,y],["L",x,y],["Q",cx,cy,x,y],["Z"]], fill?, stroke?, width? }
 *   { type: "line", x1, y1, x2, y2, stroke, width }
 *   { type: "polyline", points: [[x,y],…], stroke, width }
 *   { type: "circle", cx, cy, r, fill, stroke?, width? }
 *   { type: "wedge", cx, cy, r, a0, a1, fill, stroke?, width? }   (각도는 라디안, 12시 방향 = -π/2)
 *   { type: "text", x, y, text, size, color, anchor: "start"|"middle"|"end", weight?, rotate? }
 *     (y는 글자의 세로 가운데 기준)
 */

/** 한글을 우선하는 글꼴 목록 (Windows: 맑은 고딕) */
export const FONT_FAMILY = "'Malgun Gothic', '맑은 고딕', 'Apple SD Gothic Neo', 'Noto Sans KR', 'Nanum Gothic', sans-serif";

/** 글자 폭 추정 (배치 계산용, SVG·PNG 같은 값을 쓰기 위해 근사치 사용) */
export function textWidth(text, size) {
  let width = 0;
  for (const ch of String(text)) {
    if (/[ᄀ-ᇿ　-鿿가-힯＀-￯]/.test(ch)) width += 1.0;
    else if (/[0-9]/.test(ch)) width += 0.58;
    else if (/[A-Z]/.test(ch)) width += 0.66;
    else if (ch === " ") width += 0.3;
    else if (/[.,:;'|!il]/.test(ch)) width += 0.3;
    else width += 0.54;
  }
  return width * size;
}

const escapeXml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
const n = (v) => Math.round(v * 100) / 100;

function pathData(d) {
  return d
    .map(([cmd, ...args]) => `${cmd}${args.map(n).join(" ")}`)
    .join(" ");
}

/** scene → SVG 문자열 */
export function toSvg(scene) {
  const { width, height, background, items, title } = scene;
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${escapeXml(FONT_FAMILY)}">`,
    title ? `<title>${escapeXml(title)}</title>` : "",
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${background}"/>`,
  ];
  for (const it of items) {
    switch (it.type) {
      case "rect":
        out.push(`<rect x="${n(it.x)}" y="${n(it.y)}" width="${n(it.w)}" height="${n(it.h)}" fill="${it.fill}"/>`);
        break;
      case "path":
        out.push(
          `<path d="${pathData(it.d)}" fill="${it.fill ?? "none"}"${it.stroke ? ` stroke="${it.stroke}" stroke-width="${it.width ?? 1}"` : ""}/>`,
        );
        break;
      case "line":
        out.push(`<line x1="${n(it.x1)}" y1="${n(it.y1)}" x2="${n(it.x2)}" y2="${n(it.y2)}" stroke="${it.stroke}" stroke-width="${it.width}"/>`);
        break;
      case "polyline":
        out.push(
          `<polyline points="${it.points.map(([x, y]) => `${n(x)},${n(y)}`).join(" ")}" fill="none" stroke="${it.stroke}" stroke-width="${it.width}" stroke-linejoin="round" stroke-linecap="round"/>`,
        );
        break;
      case "circle":
        out.push(
          `<circle cx="${n(it.cx)}" cy="${n(it.cy)}" r="${n(it.r)}" fill="${it.fill}"${it.stroke ? ` stroke="${it.stroke}" stroke-width="${it.width ?? 1}"` : ""}/>`,
        );
        break;
      case "wedge": {
        const { cx, cy, r, a0, a1 } = it;
        const full = a1 - a0 >= Math.PI * 2 - 1e-6;
        const stroke = it.stroke ? ` stroke="${it.stroke}" stroke-width="${it.width ?? 1}" stroke-linejoin="round"` : "";
        if (full) {
          out.push(`<circle cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}" fill="${it.fill}"${stroke}/>`);
          break;
        }
        const x0 = cx + r * Math.cos(a0);
        const y0 = cy + r * Math.sin(a0);
        const x1 = cx + r * Math.cos(a1);
        const y1 = cy + r * Math.sin(a1);
        const large = a1 - a0 > Math.PI ? 1 : 0;
        out.push(`<path d="M${n(cx)} ${n(cy)} L${n(x0)} ${n(y0)} A${n(r)} ${n(r)} 0 ${large} 1 ${n(x1)} ${n(y1)} Z" fill="${it.fill}"${stroke}/>`);
        break;
      }
      case "text": {
        const anchor = { start: "start", middle: "middle", end: "end" }[it.anchor ?? "start"];
        const transform = it.rotate ? ` transform="rotate(${it.rotate} ${n(it.x)} ${n(it.y)})"` : "";
        out.push(
          `<text x="${n(it.x)}" y="${n(it.y)}" font-size="${it.size}" fill="${it.color}" text-anchor="${anchor}" dominant-baseline="central"${it.weight ? ` font-weight="${it.weight}"` : ""}${transform}>${escapeXml(it.text)}</text>`,
        );
        break;
      }
      default:
        break;
    }
  }
  out.push("</svg>");
  return out.filter(Boolean).join("\n");
}

/** scene → Canvas 2D 컨텍스트 (PNG용). scale배로 그려 선명하게 만든다. */
export function drawOnCanvas(ctx, scene, scale) {
  ctx.scale(scale, scale);
  ctx.fillStyle = scene.background;
  ctx.fillRect(0, 0, scene.width, scene.height);
  for (const it of scene.items) {
    ctx.save();
    switch (it.type) {
      case "rect":
        ctx.fillStyle = it.fill;
        ctx.fillRect(it.x, it.y, it.w, it.h);
        break;
      case "path":
        ctx.beginPath();
        for (const [cmd, ...a] of it.d) {
          if (cmd === "M") ctx.moveTo(a[0], a[1]);
          else if (cmd === "L") ctx.lineTo(a[0], a[1]);
          else if (cmd === "Q") ctx.quadraticCurveTo(a[0], a[1], a[2], a[3]);
          else if (cmd === "Z") ctx.closePath();
        }
        if (it.fill) {
          ctx.fillStyle = it.fill;
          ctx.fill();
        }
        if (it.stroke) {
          ctx.strokeStyle = it.stroke;
          ctx.lineWidth = it.width ?? 1;
          ctx.stroke();
        }
        break;
      case "line":
        ctx.beginPath();
        ctx.moveTo(it.x1, it.y1);
        ctx.lineTo(it.x2, it.y2);
        ctx.strokeStyle = it.stroke;
        ctx.lineWidth = it.width;
        ctx.stroke();
        break;
      case "polyline":
        ctx.beginPath();
        it.points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.strokeStyle = it.stroke;
        ctx.lineWidth = it.width;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.stroke();
        break;
      case "circle":
        ctx.beginPath();
        ctx.arc(it.cx, it.cy, it.r, 0, Math.PI * 2);
        ctx.fillStyle = it.fill;
        ctx.fill();
        if (it.stroke) {
          ctx.strokeStyle = it.stroke;
          ctx.lineWidth = it.width ?? 1;
          ctx.stroke();
        }
        break;
      case "wedge":
        ctx.beginPath();
        if (it.a1 - it.a0 >= Math.PI * 2 - 1e-6) ctx.arc(it.cx, it.cy, it.r, 0, Math.PI * 2);
        else {
          ctx.moveTo(it.cx, it.cy);
          ctx.arc(it.cx, it.cy, it.r, it.a0, it.a1);
          ctx.closePath();
        }
        ctx.fillStyle = it.fill;
        ctx.fill();
        if (it.stroke) {
          ctx.strokeStyle = it.stroke;
          ctx.lineWidth = it.width ?? 1;
          ctx.lineJoin = "round";
          ctx.stroke();
        }
        break;
      case "text":
        ctx.font = `${it.weight === "bold" ? "bold " : ""}${it.size}px ${FONT_FAMILY}`;
        ctx.fillStyle = it.color;
        ctx.textAlign = it.anchor === "middle" ? "center" : it.anchor === "end" ? "right" : "left";
        ctx.textBaseline = "middle";
        ctx.translate(it.x, it.y);
        if (it.rotate) ctx.rotate((it.rotate * Math.PI) / 180);
        ctx.fillText(it.text, 0, 0);
        break;
      default:
        break;
    }
    ctx.restore();
  }
}
