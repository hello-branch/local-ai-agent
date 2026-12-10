/**
 * 네이티브 모듈 지연 로드 (sharp, @napi-rs/canvas)
 * =============================================================================
 * sharp·@napi-rs/canvas는 import 순간 서명 없는 네이티브 파일(.node)을 연다.
 * 정적 import로 두면 Windows 스마트 앱 컨트롤·WDAC가 이 파일을 막았을 때
 * 업로드·OCR 관련 모듈 전체가 불러와지지 않아, 이미지와 무관한 문서(txt·docx·xlsx·hwpx)까지 처리하지 못한다.
 *
 * 그래서 duckdb-session.ts의 loadDuckDb()와 같은 방식으로 처음 쓸 때만 동적으로 불러온다.
 *   - 성공한 모듈만 기억한다. 실패는 기억하지 않는다(보안 정책 판정이 바뀌면 다음 호출에서 다시 시도).
 *   - 실패는 원인을 알 수 있는 NativeModuleError로 바꾼다.
 *
 * import 지정자("sharp", "@napi-rs/canvas")는 next.config.ts의 serverExternalPackages와 같아야
 * standalone 빌드에서 번들되지 않고 node_modules에서 그대로 불러와진다.
 */
import type SharpDefault from "sharp";

export type SharpFn = typeof SharpDefault;
export type CanvasModule = typeof import("@napi-rs/canvas");

/** Windows 애플리케이션 제어 정책(스마트 앱 컨트롤·WDAC) 차단을 나타내는 오류 문구 */
const APP_CONTROL_PATTERN = /Application Control|blocked|0x800711C7|0xC0000428/i;

/** 네이티브 모듈을 불러오지 못함 */
export class NativeModuleError extends Error {
  constructor(
    message: string,
    /** Windows 보안 정책 차단으로 보이는지 */
    readonly blocked: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "NativeModuleError";
  }
}

/** 오류와 그 cause의 메시지·코드를 한 줄로 모은다 (번들러·테스트 도구가 원래 오류를 cause로 감싸는 경우 대비) */
function describeError(error: unknown): { text: string; first: string; code: string } {
  const parts: string[] = [];
  let code = "";
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current; depth++) {
    if (current instanceof Error) {
      parts.push(current.message);
      const errorCode = (current as NodeJS.ErrnoException).code;
      if (!code && typeof errorCode === "string") code = errorCode;
      current = current.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  const original = parts[parts.length - 1] ?? String(error);
  return { text: parts.join(" "), first: original.split("\n")[0] ?? original, code };
}

/** 애플리케이션 제어 정책 차단으로 보이는 오류인지 */
export function isAppControlBlockError(error: unknown): boolean {
  return APP_CONTROL_PATTERN.test(describeError(error).text);
}

/** 모듈 불러오기 실패 → 사용자에게 보여 줄 NativeModuleError */
export function toNativeModuleError(label: string, fileHint: string, error: unknown): NativeModuleError {
  const { text, first, code } = describeError(error);
  if (APP_CONTROL_PATTERN.test(text)) {
    return new NativeModuleError(
      `${label}을(를) Windows 보안 정책(스마트 앱 컨트롤·WDAC)이 차단해 사용할 수 없습니다. 관리자에게 ${fileHint} 허용을 요청하세요.`,
      true,
      { cause: error },
    );
  }
  // ERR_DLOPEN_FAILED는 DLL 누락으로도 나므로 차단으로 단정하지 않고 가능성만 알린다.
  const hint = code === "ERR_DLOPEN_FAILED" ? " (Windows 스마트 앱 컨트롤·WDAC 차단일 수 있습니다)" : "";
  return new NativeModuleError(`${label}을(를) 불러오지 못했습니다${hint}: ${first}`, false, { cause: error });
}

/**
 * 지연 로더 만들기: 처음 호출할 때 importer를 실행하고, 성공한 결과만 기억한다.
 * @param label    오류 문구에 쓸 이름 (예: "이미지 처리 모듈(sharp)")
 * @param fileHint 허용을 요청할 파일 (예: "sharp 네이티브 파일(.node)")
 * @param importer 실제 동적 import (테스트에서 실패하는 importer를 넣을 수 있다)
 */
export function createLazyNativeLoader<T>(label: string, fileHint: string, importer: () => Promise<T>): () => Promise<T> {
  let loaded: T | null = null;
  return async () => {
    if (loaded) return loaded;
    try {
      loaded = await importer();
      return loaded;
    } catch (error) {
      throw toNativeModuleError(label, fileHint, error);
    }
  };
}

/** sharp (이미지 전처리·메타데이터) */
export const loadSharp: () => Promise<SharpFn> = createLazyNativeLoader(
  "이미지 처리 모듈(sharp)",
  "sharp 네이티브 파일(@img/sharp-win32-x64의 .node)",
  async () => {
    const mod = (await import("sharp")) as unknown as { default?: SharpFn } & SharpFn;
    // CJS 모듈(module.exports = sharp)이므로 default가 함수다. 환경에 따라 네임스페이스 자체가 함수일 수도 있다.
    return typeof mod.default === "function" ? mod.default : mod;
  },
);

/** @napi-rs/canvas (PDF 페이지 렌더링) */
export const loadCanvas: () => Promise<CanvasModule> = createLazyNativeLoader(
  "PDF 렌더링 모듈(@napi-rs/canvas)",
  "@napi-rs/canvas 네이티브 파일(.node)",
  () => import("@napi-rs/canvas"),
);
