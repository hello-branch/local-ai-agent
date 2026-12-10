/**
 * 텍스트 파일 읽기 도우미 (read_file, search_code 공용)
 * =============================================================================
 * 한국 업무 환경에서는 UTF-8과 함께 CP949(EUC-KR 확장) 파일이 섞여 있다.
 * (예: 엑셀에서 저장한 CSV, 오래된 소스 코드·로그)
 * 메모장의 "유니코드" 저장, PowerShell 5.1 Out-File 기본값은 UTF-16LE(BOM 포함)이다.
 *
 * 처리 순서
 *   1) BOM을 먼저 본다.
 *        FF FE    → UTF-16LE,  FE FF → UTF-16BE  (NUL 바이트가 섞여 있어도 텍스트로 본다)
 *        EF BB BF → UTF-8 (BOM은 제거)
 *   2) BOM이 없고 NUL 바이트(0x00)가 있으면 바이너리 파일로 보고 읽지 않는다.
 *   3) UTF-8로 엄격하게 디코딩(fatal) → 성공하면 UTF-8
 *   4) 실패하면 EUC-KR(CP949 호환)로 디코딩
 *      Node.js 기본 빌드(full-icu)의 TextDecoder가 euc-kr·utf-16be를 지원한다.
 */
import fs from "node:fs/promises";

export interface DecodedText {
  text: string;
  encoding: "utf-8" | "euc-kr" | "utf-16le" | "utf-16be";
}

/** BOM으로 판별한 UTF-16 인코딩 (없으면 null) */
export function utf16BomEncoding(buffer: Uint8Array): "utf-16le" | "utf-16be" | null {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return "utf-16le";
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return "utf-16be";
  return null;
}

/** 앞부분(최대 8KB)에 NUL 바이트가 있으면 바이너리로 판단 (UTF-16 BOM이 있으면 텍스트) */
export function looksBinary(buffer: Uint8Array): boolean {
  if (utf16BomEncoding(buffer)) return false;
  const sample = buffer.subarray(0, 8_192);
  return sample.includes(0);
}

/** 바이트 배열을 텍스트로 디코딩 (UTF-16 BOM → UTF-8 → EUC-KR 순서로 시도) */
export function decodeText(buffer: Uint8Array): DecodedText {
  const utf16 = utf16BomEncoding(buffer);
  // TextDecoder는 기본값(ignoreBOM: false)으로 맨 앞 BOM을 제거한다.
  if (utf16) return { text: new TextDecoder(utf16).decode(buffer), encoding: utf16 };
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
