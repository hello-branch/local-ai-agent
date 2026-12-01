/**
 * OCR 엔진 (설계서 §7.4)
 * =============================================================================
 * OcrEngine 인터페이스 뒤에 실제 엔진을 둔다. (테스트에서는 가짜 엔진 사용)
 *
 * TesseractCliEngine
 *   - 반입한 tesseract.exe(Tesseract 5, Apache-2.0)를 페이지마다 실행한다.
 *   - 출력 형식은 TSV: 단어마다 위치·신뢰도(conf)가 있어 페이지 평균 신뢰도를 계산할 수 있다.
 *   - 단어를 블록·문단·줄 번호로 묶어 원래 줄바꿈 구조를 복원한다.
 *   - 한국어 학습 데이터(kor.traineddata, 가능하면 tessdata_best)가 tessdataDir에 있어야 한다.
 *
 * ※ 중국 Baidu의 PaddleOCR은 모델 정책상 제외했다.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface OcrResult {
  text: string;
  /** 단어 신뢰도 평균 (0~100). 인식된 단어가 없으면 0 */
  confidence: number;
}

export interface OcrEngine {
  /** 엔진을 쓸 수 있는지 (실행 파일·학습 데이터 존재 여부). 쓸 수 없으면 이유 문자열 */
  checkAvailable(): Promise<string | null>;
  /** PNG 이미지 1장 인식 */
  recognize(png: Buffer, signal: AbortSignal): Promise<OcrResult>;
}

/**
 * Tesseract TSV 출력 해석
 * 열: level page_num block_num par_num line_num word_num left top width height conf text
 * level 5 = 단어. conf -1은 단어가 아닌 행(블록·줄 정보)이다.
 */
export function parseTesseractTsv(tsv: string): OcrResult {
  const lines = new Map<string, string[]>();
  const paragraphOf = new Map<string, string>();
  let confidenceSum = 0;
  let weight = 0;

  for (const row of tsv.split(/\r?\n/).slice(1)) {
    const cols = row.split("\t");
    if (cols.length < 12 || cols[0] !== "5") continue;
    const text = cols.slice(11).join("\t").trim();
    const conf = Number(cols[10]);
    if (!text || conf < 0) continue;

    const lineKey = `${cols[1]}-${cols[2]}-${cols[3]}-${cols[4]}`;
    const words = lines.get(lineKey) ?? [];
    words.push(text);
    lines.set(lineKey, words);
    paragraphOf.set(lineKey, `${cols[1]}-${cols[2]}-${cols[3]}`);
    // 긴 단어의 신뢰도에 더 큰 비중을 둔다.
    confidenceSum += conf * text.length;
    weight += text.length;
  }

  // 줄은 공백으로, 문단이 바뀌면 빈 줄을 넣는다.
  const output: string[] = [];
  let lastParagraph: string | null = null;
  for (const [key, words] of lines) {
    const paragraph = paragraphOf.get(key)!;
    if (lastParagraph !== null && paragraph !== lastParagraph) output.push("");
    output.push(words.join(" "));
    lastParagraph = paragraph;
  }
  return { text: output.join("\n").trim(), confidence: weight > 0 ? confidenceSum / weight : 0 };
}

export class TesseractCliEngine implements OcrEngine {
  /**
   * @param getOptions 실행 파일·학습 데이터 경로·언어 등 (설정 변경 반영을 위해 함수)
   */
  constructor(
    private readonly getOptions: () => {
      tesseractPath: string;
      tessdataDir: string;
      languages: string[];
      psm: number;
      pageTimeoutSec: number;
    },
  ) {}

  async checkAvailable(): Promise<string | null> {
    const { tesseractPath, tessdataDir, languages } = this.getOptions();
    try {
      await fs.access(tesseractPath);
    } catch {
      return `Tesseract 실행 파일이 없습니다: ${tesseractPath} (bin/README.md의 OCR 반입 안내 참고)`;
    }
    for (const lang of languages) {
      try {
        await fs.access(path.join(tessdataDir, `${lang}.traineddata`));
      } catch {
        return `OCR 학습 데이터가 없습니다: ${path.join(tessdataDir, `${lang}.traineddata`)}`;
      }
    }
    return null;
  }

  async recognize(png: Buffer, signal: AbortSignal): Promise<OcrResult> {
    const { tesseractPath, tessdataDir, languages, psm, pageTimeoutSec } = this.getOptions();
    // 표준 입력 전달은 Windows 빌드에 따라 불안정해 임시 파일을 쓴다.
    const input = path.join(os.tmpdir(), `laa-ocr-${randomUUID()}.png`);
    await fs.writeFile(input, png);
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          tesseractPath,
          [input, "stdout", "-l", languages.join("+"), "--psm", String(psm), "--tessdata-dir", tessdataDir, "tsv"],
          {
            windowsHide: true,
            timeout: pageTimeoutSec * 1_000,
            maxBuffer: 32 * 1024 * 1024,
            signal,
            encoding: "utf8",
          },
          (error, out) => (error ? reject(error) : resolve(out)),
        );
      });
      return parseTesseractTsv(stdout);
    } finally {
      await fs.rm(input, { force: true });
    }
  }
}
