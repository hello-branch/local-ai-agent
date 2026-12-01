/**
 * ZIP 압축 폭탄 방어 (DOCX·XLSX·PPTX·HWPX는 모두 ZIP 형식)
 * =============================================================================
 * 업로드 크기 제한(rag.maxUploadMb)은 "압축된" 크기만 본다. 수 MB짜리 ZIP이 풀면 수 GB가 되는
 * 압축 폭탄을 올리면 서버 메모리가 바닥난다. 그래서 풀기 전에 중앙 디렉터리에 적힌 원본 크기를 확인한다.
 *
 * - fflate는 항목을 풀 때 출력 버퍼를 중앙 디렉터리의 원본 크기(originalSize)만큼만 잡고 그 이상은 쓰지 않는다.
 *   따라서 크기를 작게 속인 항목도 적힌 크기 이상으로 메모리를 쓰지 못한다(내용이 잘릴 뿐).
 * - 필요한 항목만 푼다(filter). 이미지·미디어 같은 큰 항목은 읽지도 않는다.
 * - DOCX·XLSX는 외부 라이브러리(mammoth·exceljs)가 직접 풀기 때문에, 넘기기 전에 assertZipWithinLimits로
 *   전체 원본 크기만 미리 확인한다.
 */
import { unzipSync } from "fflate";

/** 압축 해제 한도 */
export interface ZipLimits {
  /** 푼 전체 크기 상한(바이트) */
  maxTotalBytes: number;
  /** 항목 1개의 상한(바이트) */
  maxEntryBytes: number;
}

const MB = 1024 * 1024;

/** 전체 한도의 상한·하한 (업로드 한도가 아주 크거나 작아도 이 범위 안에서 정한다) */
const MAX_TOTAL_CEILING = 1024 * MB;
const MIN_TOTAL_FLOOR = 100 * MB;
/** 항목 1개 상한: 문자열로 바꿀 XML이 이보다 크면 V8 문자열 한계·메모리 문제가 생긴다 */
const MAX_ENTRY_BYTES = 256 * MB;

/** 기본 한도 (설정을 모를 때) */
export const DEFAULT_ZIP_LIMITS: ZipLimits = { maxTotalBytes: 500 * MB, maxEntryBytes: MAX_ENTRY_BYTES };

/**
 * 업로드 한도에서 압축 해제 한도 계산
 * 일반 오피스 문서의 압축률은 보통 10배 이하이므로 업로드 한도의 10배를 허용하되 100MB~1GB로 제한한다.
 */
export function zipLimitsForUpload(maxUploadMb: number): ZipLimits {
  const total = Math.min(MAX_TOTAL_CEILING, Math.max(MIN_TOTAL_FLOOR, maxUploadMb * 10 * MB));
  return { maxTotalBytes: total, maxEntryBytes: Math.min(total, MAX_ENTRY_BYTES) };
}

const toMb = (bytes: number) => `${Math.ceil(bytes / MB)}MB`;

/** 압축 해제 한도 초과 (사용자에게 그대로 보여 줄 문구) */
export class ZipTooLargeError extends Error {
  constructor(detail: string) {
    super(`압축을 풀면 너무 큰 문서입니다(${detail}). 압축 폭탄이 의심되거나 문서가 지나치게 큽니다.`);
    this.name = "ZipTooLargeError";
  }
}

/**
 * 한도를 확인하며 ZIP 풀기 (공통)
 * @param wanted  크기를 셀 항목 조건 (assert 용도면 모든 항목)
 * @param extract true면 조건에 맞는 항목을 실제로 푼다. false면 크기만 확인한다.
 */
function unzipWithinLimits(
  data: Uint8Array,
  wanted: (name: string) => boolean,
  extract: boolean,
  limits: ZipLimits,
): Record<string, Uint8Array> {
  let total = 0;
  try {
    return unzipSync(data, {
      filter: (file) => {
        if (!wanted(file.name)) return false;
        if (file.originalSize > limits.maxEntryBytes) {
          throw new ZipTooLargeError(`${file.name} ${toMb(file.originalSize)} > 항목 한도 ${toMb(limits.maxEntryBytes)}`);
        }
        total += file.originalSize;
        if (total > limits.maxTotalBytes) throw new ZipTooLargeError(`전체 한도 ${toMb(limits.maxTotalBytes)} 초과`);
        return extract;
      },
    });
  } catch (error) {
    if (error instanceof ZipTooLargeError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`문서(ZIP 형식)를 열 수 없습니다. 파일이 손상되었을 수 있습니다: ${reason}`);
  }
}

/**
 * 필요한 항목만 크기 한도 안에서 풀어 UTF-8 문자열로 돌려준다.
 * @param wanted 풀 항목 이름 조건
 */
export function readZipTextEntries(
  data: Uint8Array,
  wanted: (name: string) => boolean,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): Map<string, string> {
  const entries = unzipWithinLimits(data, wanted, true, limits);
  const decoder = new TextDecoder("utf-8");
  return new Map(Object.entries(entries).map(([name, bytes]) => [name, decoder.decode(bytes)]));
}

/**
 * 아무것도 풀지 않고 중앙 디렉터리의 원본 크기만 합산해 한도를 넘으면 오류
 * (외부 라이브러리가 직접 ZIP을 푸는 DOCX·XLSX용)
 */
export function assertZipWithinLimits(data: Uint8Array, limits: ZipLimits = DEFAULT_ZIP_LIMITS): void {
  unzipWithinLimits(data, () => true, false, limits);
}
