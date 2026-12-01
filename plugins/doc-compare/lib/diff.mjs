/**
 * 차이 계산 (Myers 알고리즘, O((N+M)·D))
 * =============================================================================
 * - diffSequences(a, b): 두 배열의 최소 편집 스크립트 → [{ type: "equal"|"delete"|"insert", a, b }]
 * - 공통 앞부분·뒷부분을 먼저 잘라 내어 실제 비교 범위를 줄인다(문서 비교는 대부분 일부만 바뀜).
 * - 편집 거리(D)가 maxEdits를 넘으면 "너무 많이 다름"으로 보고 null을 돌려준다(메모리·시간 보호).
 */

/**
 * @template T
 * @param {T[]} a
 * @param {T[]} b
 * @param {number} maxEdits
 * @returns {{ type: "equal" | "delete" | "insert", aIndex: number, bIndex: number }[] | null}
 */
export function diffSequences(a, b, maxEdits = 5_000) {
  // 1) 공통 앞부분·뒷부분
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const ops = [];
  for (let i = 0; i < start; i += 1) ops.push({ type: "equal", aIndex: i, bIndex: i });

  // 2) 가운데 부분 Myers
  const middle = myers(a, b, start, endA, start, endB, maxEdits);
  if (middle === null) return null;
  ops.push(...middle);

  for (let i = 0; i < a.length - endA; i += 1) ops.push({ type: "equal", aIndex: endA + i, bIndex: endB + i });
  return ops;
}

function myers(a, b, a0, a1, b0, b1, maxEdits) {
  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0 && m === 0) return [];
  if (n === 0) return Array.from({ length: m }, (_, j) => ({ type: "insert", aIndex: a0, bIndex: b0 + j }));
  if (m === 0) return Array.from({ length: n }, (_, i) => ({ type: "delete", aIndex: a0 + i, bIndex: b0 }));

  const max = Math.min(n + m, maxEdits);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  // d마다 V의 [-d, d] 구간만 저장 → 메모리 O(D²)
  const trace = [];
  let found = -1;
  for (let d = 0; d <= max; d += 1) {
    const snapshot = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) found = d;
    }
    for (let k = -d; k <= d; k += 1) snapshot[k + d] = v[offset + k];
    trace.push(snapshot);
    if (found >= 0) break;
  }
  if (found < 0) return null;

  // 3) 역추적
  const ops = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d -= 1) {
    const prev = trace[d - 1];
    const k = x - y;
    const get = (kk) => prev[kk + (d - 1)];
    const prevK = k === -d || (k !== d && get(k - 1) < get(k + 1)) ? k + 1 : k - 1;
    const prevX = get(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      ops.push({ type: "equal", aIndex: a0 + x, bIndex: b0 + y });
    }
    if (x === prevX) {
      y -= 1;
      ops.push({ type: "insert", aIndex: a0 + x, bIndex: b0 + y });
    } else {
      x -= 1;
      ops.push({ type: "delete", aIndex: a0 + x, bIndex: b0 + y });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    ops.push({ type: "equal", aIndex: a0 + x, bIndex: b0 + y });
  }
  return ops.reverse();
}

/**
 * 문장 안 단어 단위 차이 → "계약 금액은 [-1,000만원-]{+1,200만원+}으로" 형식
 * 공백을 기준으로 나누고, 공백도 토큰으로 남겨 원문 간격을 보존한다.
 */
export function inlineWordDiff(before, after) {
  const tokenize = (s) => s.match(/\s+|[^\s]+/g) ?? [];
  const a = tokenize(before);
  const b = tokenize(after);
  const ops = diffSequences(a, b, 2_000);
  if (!ops) return null;
  let out = "";
  let del = "";
  let ins = "";
  const flush = () => {
    if (del.trim()) out += `[-${del.trim()}-]`;
    if (ins.trim()) out += `{+${ins.trim()}+}`;
    if ((del.trim() || ins.trim()) && /\s$/.test(del || ins)) out += " ";
    del = "";
    ins = "";
  };
  for (const op of ops) {
    if (op.type === "equal") {
      flush();
      out += a[op.aIndex];
    } else if (op.type === "delete") del += a[op.aIndex];
    else ins += b[op.bIndex];
  }
  flush();
  return out;
}

/** 두 문자열의 유사도(0~1): 글자 기준 공통 비율 (짧은 문단 짝짓기에 사용) */
export function similarity(before, after) {
  if (before === after) return 1;
  if (!before || !after) return 0;
  const a = [...before];
  const b = [...after];
  const ops = diffSequences(a, b, 1_000);
  if (!ops) return 0;
  const same = ops.filter((o) => o.type === "equal").length;
  return (2 * same) / (a.length + b.length);
}
