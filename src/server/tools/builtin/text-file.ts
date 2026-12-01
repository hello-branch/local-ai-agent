/**
 * 텍스트 파일 읽기 도우미 (read_file, search_code 공용)
 * =============================================================================
 * 한국 업무 환경에서는 UTF-8과 함께 CP949(EUC-KR 확장) 파일이 섞여 있다.
 * (예: 엑셀에서 저장한 CSV, 오래된 소스 코드·로그)
 *
 * 처리 순서
 *   1) NUL 바이트(0x00)가 있으면 바이너리 파일로 보고 읽지 않는다.
 *   2) UTF-8로 엄격하게 디코딩(fatal) → 성공하면 UTF-8
 *   3) 실패하면 EUC-KR(CP949 호환)로 디코딩
 *      Node.js 기본 빌드(full-icu)의 TextDecoder가 euc-kr을 지원한다.
 *   4) UTF-8 BOM(EF BB BF)은 제거한다.
 */
import fs from "node:fs/promises";

export interface DecodedText {
  text: string;
  encoding: "utf-8" | "euc-kr";
}

/** 앞부분(최대 8KB)에 NUL 바이트가 있으면 바이너리로 판단 */
export function looksBinary(buffer: Uint8Array): boolean {
  const sample = buffer.subarray(0, 8_192);
  return sample.includes(0);
}

/** 바이트 배열을 텍스트로 디코딩 (UTF-8 → EUC-KR 순서로 시도) */
export function decodeText(buffer: Uint8Array): DecodedText {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    return { text: text.replace(/^﻿/, ""), encoding: "utf-8" };
  } catch {
    return { text: new TextDecoder("euc-kr").decode(buffer), encoding: "euc-kr" };
  }
}

/** 파일을 읽어 텍스트로 돌려준다. 바이너리면 null */
export async function readTextFile(filePath: string): Promise<DecodedText | null> {
  const buffer = await fs.readFile(filePath);
  if (looksBinary(buffer)) return null;
  return decodeText(buffer);
}
