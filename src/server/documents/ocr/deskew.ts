/**
 * 기울기 추정 (설계서 §7.4 전처리 "기울기 보정 ±10°") – [Phase 4]
 * =============================================================================
 * 스캐너에 종이가 비뚤게 들어가면 글줄이 기울어 Tesseract 정확도가 크게 떨어진다.
 *
 * 방법: 투영 프로파일(projection profile)
 *   - 이미지를 작게 줄여 어두운 점(글자)만 모은다.
 *   - 후보 각도 θ마다 점들을 -θ만큼 돌렸을 때의 "행 번호"를 세어 행별 점 개수 히스토그램을 만든다.
 *   - 글줄이 수평이 되는 각도에서는 점이 몇몇 행에 몰려 히스토그램이 뾰족해진다 → 제곱합이 최대.
 *   - 1° 간격으로 거칠게 찾은 뒤, 최적값 주변을 0.1° 간격으로 다시 찾는다.
 *
 * 이미지를 실제로 회전시키지 않고 좌표만 계산하므로 빠르다(1000px 폭, 수만 점 × 수십 각도).
 * 반환값은 "글줄이 시계 방향으로 기운 각도(도)"이다. 바로 세우려면 sharp.rotate(-각도)를 쓴다.
 */

/** 분석에 쓰는 최대 점 수 (넘으면 일정 간격으로 표본 추출) */
const MAX_POINTS = 60_000;

/**
 * @param pixels 흑백(1채널) 픽셀 값 0~255, 행 우선
 * @param width  가로 픽셀 수
 * @param height 세로 픽셀 수
 * @param maxDeg 탐색 범위 ±도
 * @returns 기울기(도). 글자가 너무 적어 판단할 수 없으면 0
 */
export function estimateSkewAngle(pixels: Uint8Array, width: number, height: number, maxDeg: number): number {
  // 1) 어두운 점 모으기 (평균 밝기보다 충분히 어두운 픽셀)
  let sum = 0;
  for (let i = 0; i < pixels.length; i += 1) sum += pixels[i]!;
  const threshold = Math.min(128, (sum / Math.max(1, pixels.length)) * 0.6);
  const xs: number[] = [];
  const ys: number[] = [];
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if (pixels[row + x]! < threshold) {
        xs.push(x);
        ys.push(y);
      }
    }
  }
  // 글자가 거의 없는 페이지(빈 페이지, 사진)는 보정하지 않는다.
  if (xs.length < 200) return 0;
  const stride = Math.max(1, Math.ceil(xs.length / MAX_POINTS));

  const diagonal = Math.ceil(Math.hypot(width, height));
  const bins = new Float64Array(diagonal * 2 + 1);

  /** θ(도)에서의 프로파일 점수 */
  const score = (deg: number): number => {
    const rad = (deg * Math.PI) / 180;
    const sin = Math.sin(rad);
    const cos = Math.cos(rad);
    bins.fill(0);
    for (let i = 0; i < xs.length; i += stride) {
      // 점을 -θ 회전했을 때의 y 좌표
      const r = Math.round(ys[i]! * cos - xs[i]! * sin) + diagonal;
      bins[r] = bins[r]! + 1;
    }
    let total = 0;
    for (let i = 0; i < bins.length; i += 1) total += bins[i]! * bins[i]!;
    return total;
  };

  /** [from, to] 구간을 step 간격으로 탐색해 점수가 가장 높은 각도 */
  const search = (from: number, to: number, step: number): number => {
    let best = 0;
    let bestScore = -1;
    for (let deg = from; deg <= to + 1e-9; deg += step) {
      const value = score(deg);
      // 점수가 같으면 0°에 가까운 쪽을 고른다(불필요한 회전 방지).
      if (value > bestScore || (value === bestScore && Math.abs(deg) < Math.abs(best))) {
        best = deg;
        bestScore = value;
      }
    }
    return best;
  };

  const coarse = search(-maxDeg, maxDeg, 1);
  const fine = search(Math.max(-maxDeg, coarse - 1), Math.min(maxDeg, coarse + 1), 0.1);
  return Math.round(fine * 10) / 10;
}
