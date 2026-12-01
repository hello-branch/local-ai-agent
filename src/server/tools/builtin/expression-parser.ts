/**
 * 안전한 수식 계산기 (calculator Tool 내부 구현)
 * =============================================================================
 * eval()이나 new Function()은 임의 코드 실행 위험이 있어 쓰지 않는다.
 * 대신 수식만 이해하는 작은 재귀 하강 파서(recursive descent parser)를 직접 구현한다.
 *
 * 지원 문법 (우선순위 낮은 것 → 높은 것)
 *   expression := term (("+" | "-") term)*
 *   term       := power (("*" | "/" | "%") power)*
 *   power      := unary ("^" power)?             ← 오른쪽 결합: 2^3^2 = 2^9
 *   unary      := ("+" | "-") unary | primary
 *   primary    := 숫자 | 상수 | 함수 "(" 인자 ("," 인자)* ")" | "(" expression ")"
 *
 * 숫자: 123, 3.14, 1e-3, 1,234,567(천 단위 쉼표는 함수 인자가 아닐 때 제거)
 * 상수: pi, e
 * 함수: sqrt, abs, round, floor, ceil, log(=log10), ln, exp, sin, cos, tan, min, max, pow
 * 수식 길이는 Tool 스키마에서 500자로 제한해 과도한 연산을 막는다.
 */

/** 토큰 종류 */
type Token =
  | { kind: "number"; value: number }
  | { kind: "ident"; value: string }
  | { kind: "op"; value: string }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "comma" };

const FUNCTIONS: Record<string, (...args: number[]) => number> = {
  sqrt: Math.sqrt,
  abs: Math.abs,
  round: (x, digits = 0) => {
    const factor = 10 ** digits;
    return Math.round(x * factor) / factor;
  },
  floor: Math.floor,
  ceil: Math.ceil,
  log: Math.log10,
  ln: Math.log,
  exp: Math.exp,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  min: Math.min,
  max: Math.max,
  pow: Math.pow,
};

const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E };

/** 문자열을 토큰 목록으로 분리 */
function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    // 숫자 (지수 표기 포함)
    const numberMatch = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(input.slice(i));
    if (numberMatch) {
      tokens.push({ kind: "number", value: Number(numberMatch[0]) });
      i += numberMatch[0].length;
      continue;
    }
    // 함수·상수 이름
    const identMatch = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(input.slice(i));
    if (identMatch) {
      tokens.push({ kind: "ident", value: identMatch[0].toLowerCase() });
      i += identMatch[0].length;
      continue;
    }
    if ("+-*/%^".includes(ch)) tokens.push({ kind: "op", value: ch });
    else if (ch === "×") tokens.push({ kind: "op", value: "*" }); // 한국어 문서에서 흔한 곱셈 기호
    else if (ch === "÷") tokens.push({ kind: "op", value: "/" });
    else if (ch === "(") tokens.push({ kind: "lparen" });
    else if (ch === ")") tokens.push({ kind: "rparen" });
    else if (ch === ",") tokens.push({ kind: "comma" });
    else throw new Error(`수식에 사용할 수 없는 문자입니다: '${ch}'`);
    i += 1;
  }
  return tokens;
}

/**
 * "1,234,567 + 1"처럼 천 단위 쉼표가 있는 숫자를 먼저 합친다.
 * 함수 인자 구분 쉼표(max(1,2))와 헷갈리지 않도록 "숫자,정확히 3자리 숫자" 패턴만 합친다.
 */
function normalizeThousands(input: string): string {
  return input.replace(/\d{1,3}(,\d{3})+(?!\d)/g, (match, _group, offset: number, whole: string) => {
    // 바로 앞이 "(" 또는 ","면 함수 인자일 가능성이 있으므로 그대로 둔다. 예: max(1,234)
    const before = whole.slice(0, offset).trimEnd().at(-1);
    return before === "(" || before === "," ? match : match.replace(/,/g, "");
  });
}

class Parser {
  private position = 0;
  constructor(private readonly tokens: Token[]) {}

  parse(): number {
    const value = this.expression();
    if (this.position < this.tokens.length) {
      throw new Error("수식 끝에 해석할 수 없는 부분이 있습니다.");
    }
    return value;
  }

  private peek(): Token | undefined {
    return this.tokens[this.position];
  }

  private next(): Token | undefined {
    const token = this.tokens[this.position];
    this.position += 1;
    return token;
  }

  private isOp(...ops: string[]): boolean {
    const token = this.peek();
    return token?.kind === "op" && ops.includes(token.value);
  }

  private expression(): number {
    let value = this.term();
    while (this.isOp("+", "-")) {
      const op = (this.next() as { value: string }).value;
      const right = this.term();
      value = op === "+" ? value + right : value - right;
    }
    return value;
  }

  private term(): number {
    let value = this.power();
    while (this.isOp("*", "/", "%")) {
      const op = (this.next() as { value: string }).value;
      const right = this.power();
      if ((op === "/" || op === "%") && right === 0) throw new Error("0으로 나눌 수 없습니다.");
      value = op === "*" ? value * right : op === "/" ? value / right : value % right;
    }
    return value;
  }

  private power(): number {
    const base = this.unary();
    if (this.isOp("^")) {
      this.next();
      return base ** this.power(); // 오른쪽 결합
    }
    return base;
  }

  private unary(): number {
    if (this.isOp("+", "-")) {
      const op = (this.next() as { value: string }).value;
      const value = this.unary();
      return op === "-" ? -value : value;
    }
    return this.primary();
  }

  private primary(): number {
    const token = this.next();
    if (!token) throw new Error("수식이 중간에 끝났습니다.");

    if (token.kind === "number") return token.value;

    if (token.kind === "lparen") {
      const value = this.expression();
      if (this.next()?.kind !== "rparen") throw new Error("닫는 괄호 ')'가 없습니다.");
      return value;
    }

    if (token.kind === "ident") {
      if (token.value in CONSTANTS && this.peek()?.kind !== "lparen") {
        return CONSTANTS[token.value]!;
      }
      const fn = FUNCTIONS[token.value];
      if (!fn) throw new Error(`알 수 없는 함수 또는 상수입니다: ${token.value}`);
      if (this.next()?.kind !== "lparen") throw new Error(`함수 ${token.value} 뒤에 '('가 필요합니다.`);
      const args: number[] = [this.expression()];
      while (this.peek()?.kind === "comma") {
        this.next();
        args.push(this.expression());
      }
      if (this.next()?.kind !== "rparen") throw new Error(`함수 ${token.value}의 닫는 괄호 ')'가 없습니다.`);
      return fn(...args);
    }

    throw new Error("수식 형식이 올바르지 않습니다.");
  }
}

/** 수식을 계산한다. 형식 오류나 0으로 나누기는 Error를 던진다. */
export function evaluateExpression(input: string): number {
  const tokens = tokenize(normalizeThousands(input));
  if (tokens.length === 0) throw new Error("수식이 비어 있습니다.");
  const result = new Parser(tokens).parse();
  if (!Number.isFinite(result)) throw new Error("계산 결과가 유한한 숫자가 아닙니다(무한대 또는 정의되지 않음).");
  return result;
}
