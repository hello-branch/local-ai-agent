/**
 * GGUF 헤더 읽기 (설계서 §10.3 "GGUF 헤더 파싱 → 메타데이터 자동 입력") – [Phase 3]
 * =============================================================================
 * GGUF는 llama.cpp 모델 파일 형식이다. 파일 앞부분에 메타데이터(키-값)가 있다.
 *
 *   magic "GGUF"(4바이트) | version(u32) | tensor_count(u64) | kv_count(u64) | kv × kv_count | …
 *   kv = key(문자열) | 값 형식(u32) | 값
 *   문자열 = 길이(u64) + UTF-8 바이트,  배열 = 원소 형식(u32) + 개수(u64) + 원소들
 *   모든 숫자는 리틀 엔디언
 *
 * 토크나이저 어휘(tokenizer.ggml.tokens)는 수십만 개 문자열 배열이라 수 MB가 될 수 있으므로,
 * 파일 전체를 읽지 않고 1MB 단위로 필요한 만큼만 읽고, 큰 배열은 내용을 저장하지 않고 건너뛴다.
 *
 * 읽은 값으로 모델 등록에 필요한 정보(레이어 수, 최대 컨텍스트, 양자화, KV 캐시 크기 등)를 계산한다.
 * 또 general.name·base_model·tokenizer 이름을 정책 검사(중국 모델 탐지)에 함께 사용한다.
 */
import fs from "node:fs/promises";

/** GGUF 값 형식 번호 (const enum 대신 객체: 파일 단위 변환(SWC)과 호환) */
const GgufType = {
  UINT8: 0, INT8: 1, UINT16: 2, INT16: 3, UINT32: 4, INT32: 5, FLOAT32: 6,
  BOOL: 7, STRING: 8, ARRAY: 9, UINT64: 10, INT64: 11, FLOAT64: 12,
} as const;
type GgufType = (typeof GgufType)[keyof typeof GgufType];

/** 고정 크기 형식의 바이트 수 */
const FIXED_SIZE: Partial<Record<number, number>> = {
  [GgufType.UINT8]: 1, [GgufType.INT8]: 1, [GgufType.BOOL]: 1,
  [GgufType.UINT16]: 2, [GgufType.INT16]: 2,
  [GgufType.UINT32]: 4, [GgufType.INT32]: 4, [GgufType.FLOAT32]: 4,
  [GgufType.UINT64]: 8, [GgufType.INT64]: 8, [GgufType.FLOAT64]: 8,
};

/** 저장하는 메타데이터 값 (긴 배열은 개수만) */
export type GgufValue = string | number | boolean | GgufValue[] | { arrayLength: number };

/** llama.cpp general.file_type → 양자화 이름 */
const FILE_TYPES: Record<number, string> = {
  0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1", 10: "Q2_K",
  11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S", 17: "Q5_K_M",
  18: "Q6_K", 19: "IQ2_XXS", 20: "IQ2_XS", 21: "Q2_K_S", 22: "IQ3_XS", 23: "IQ3_XXS", 24: "IQ1_S",
  25: "IQ4_NL", 26: "IQ3_S", 27: "IQ3_M", 28: "IQ2_S", 29: "IQ2_M", 30: "IQ4_XS", 31: "IQ1_M",
  32: "BF16", 36: "TQ1_0", 37: "TQ2_0", 38: "MXFP4_MOE",
};

/** 1MB 단위로 파일을 읽는 순차 읽기 도우미 */
class BufferedFileReader {
  private buffer = Buffer.alloc(0);
  /** buffer[0]이 파일의 어느 위치인지 */
  private bufferStart = 0;
  /** 현재 읽는 위치(파일 기준) */
  position = 0;

  constructor(
    private readonly handle: fs.FileHandle,
    private readonly fileSize: number,
  ) {}

  /** n바이트가 버퍼에 있도록 보장 */
  private async ensure(n: number): Promise<void> {
    const offset = this.position - this.bufferStart;
    if (offset + n <= this.buffer.length) return;
    if (this.position + n > this.fileSize) throw new Error("GGUF 헤더가 파일 끝을 넘습니다(파일이 손상되었을 수 있습니다).");
    const size = Math.max(n, 1024 * 1024);
    const next = Buffer.alloc(Math.min(size, this.fileSize - this.position));
    await this.handle.read(next, 0, next.length, this.position);
    this.buffer = next;
    this.bufferStart = this.position;
  }

  private async slice(n: number): Promise<Buffer> {
    await this.ensure(n);
    const offset = this.position - this.bufferStart;
    this.position += n;
    return this.buffer.subarray(offset, offset + n);
  }

  /** n바이트 건너뛰기 (버퍼를 읽지 않음) */
  skip(n: number): void {
    if (this.position + n > this.fileSize) throw new Error("GGUF 헤더가 파일 끝을 넘습니다.");
    this.position += n;
  }

  async u32(): Promise<number> {
    return (await this.slice(4)).readUInt32LE(0);
  }

  async u64(): Promise<number> {
    const value = (await this.slice(8)).readBigUInt64LE(0);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("GGUF 값이 너무 큽니다.");
    return Number(value);
  }

  async string(): Promise<string> {
    const length = await this.u64();
    if (length > 64 * 1024 * 1024) throw new Error("GGUF 문자열이 비정상적으로 깁니다.");
    return (await this.slice(length)).toString("utf8");
  }

  /** 고정 크기 값 읽기 */
  async fixed(type: GgufType): Promise<number | boolean> {
    const size = FIXED_SIZE[type]!;
    const b = await this.slice(size);
    switch (type) {
      case GgufType.UINT8: return b.readUInt8(0);
      case GgufType.INT8: return b.readInt8(0);
      case GgufType.BOOL: return b.readUInt8(0) !== 0;
      case GgufType.UINT16: return b.readUInt16LE(0);
      case GgufType.INT16: return b.readInt16LE(0);
      case GgufType.UINT32: return b.readUInt32LE(0);
      case GgufType.INT32: return b.readInt32LE(0);
      case GgufType.FLOAT32: return b.readFloatLE(0);
      case GgufType.UINT64: return Number(b.readBigUInt64LE(0));
      case GgufType.INT64: return Number(b.readBigInt64LE(0));
      case GgufType.FLOAT64: return b.readDoubleLE(0);
      default: throw new Error(`알 수 없는 GGUF 형식: ${type}`);
    }
  }
}

/** 배열 원소를 이 개수까지만 저장 (그보다 길면 개수만 기록하고 건너뜀) */
const MAX_STORED_ARRAY = 64;

async function readValue(reader: BufferedFileReader, type: GgufType): Promise<GgufValue> {
  if (type === GgufType.STRING) return reader.string();
  if (type === GgufType.ARRAY) {
    const elementType = (await reader.u32()) as GgufType;
    const count = await reader.u64();
    if (count > MAX_STORED_ARRAY) {
      // 큰 배열은 건너뛴다. 고정 크기면 한 번에, 문자열이면 길이를 읽으며 하나씩.
      const fixedSize = FIXED_SIZE[elementType];
      if (fixedSize !== undefined) {
        reader.skip(fixedSize * count);
      } else if (elementType === GgufType.STRING) {
        for (let i = 0; i < count; i += 1) reader.skip(await reader.u64());
      } else {
        for (let i = 0; i < count; i += 1) await readValue(reader, elementType);
      }
      return { arrayLength: count };
    }
    const items: GgufValue[] = [];
    for (let i = 0; i < count; i += 1) items.push(await readValue(reader, elementType));
    return items;
  }
  if (FIXED_SIZE[type] !== undefined) return reader.fixed(type);
  throw new Error(`알 수 없는 GGUF 값 형식: ${type}`);
}

/** GGUF 메타데이터 전체 읽기 */
export async function readGgufMetadata(filePath: string): Promise<Map<string, GgufValue>> {
  const handle = await fs.open(filePath, "r");
  try {
    const { size } = await handle.stat();
    const reader = new BufferedFileReader(handle, size);
    const magic = (await reader.u32()).toString(16);
    if (magic !== "46554747") throw new Error("GGUF 파일이 아닙니다(파일 서명 불일치).");
    const version = await reader.u32();
    if (version < 2) throw new Error(`지원하지 않는 GGUF 버전입니다: ${version}`);
    await reader.u64(); // tensor_count (사용하지 않음)
    const kvCount = await reader.u64();

    const metadata = new Map<string, GgufValue>();
    for (let i = 0; i < kvCount; i += 1) {
      const key = await reader.string();
      const type = (await reader.u32()) as GgufType;
      metadata.set(key, await readValue(reader, type));
    }
    return metadata;
  } finally {
    await handle.close();
  }
}

/** 모델 등록에 쓸 요약 정보 */
export interface GgufSummary {
  name: string | null;
  architecture: string | null;
  license: string | null;
  baseModels: string[];
  layerCount: number | null;
  maxContext: number | null;
  quantization: string | null;
  paramsB: number | null;
  kvCacheBytesPerTokenF16: number | null;
  /** 임베딩 모델로 보이는지 (pooling_type 존재 또는 이름) */
  isEmbedding: boolean;
  /** 토크나이저 계열 (tokenizer.ggml.pre) – 정책 검사에 사용 */
  tokenizer: string | null;
}

const asNumber = (value: GgufValue | undefined): number | null => (typeof value === "number" ? value : null);
const asString = (value: GgufValue | undefined): string | null => (typeof value === "string" ? value : null);

/** 메타데이터 → 요약 */
export function summarizeGguf(metadata: Map<string, GgufValue>): GgufSummary {
  const arch = asString(metadata.get("general.architecture"));
  const get = (suffix: string) => (arch ? metadata.get(`${arch}.${suffix}`) : undefined);

  const layerCount = asNumber(get("block_count"));
  const headCount = asNumber(get("attention.head_count"));
  const headCountKv = asNumber(get("attention.head_count_kv")) ?? headCount;
  const embedding = asNumber(get("embedding_length"));
  const keyLength = asNumber(get("attention.key_length")) ?? (embedding && headCount ? embedding / headCount : null);
  const valueLength = asNumber(get("attention.value_length")) ?? keyLength;
  // 토큰 1개당 KV 캐시(f16) = 레이어 × KV헤드 × (K차원 + V차원) × 2바이트
  const kvBytes =
    layerCount && headCountKv && keyLength && valueLength ? Math.round(layerCount * headCountKv * (keyLength + valueLength) * 2) : null;

  // base_model.0.name, base_model.0.repo_url … 형식으로 여러 개가 있을 수 있다.
  const baseModels = [...metadata.entries()]
    .filter(([key, value]) => /^general\.base_model\.\d+\.(name|repo_url|organization)$/.test(key) && typeof value === "string")
    .map(([, value]) => value as string);

  // 파라미터 수: general.size_label(예: "8B")이 있으면 사용 (없으면 관리자가 입력)
  const sizeLabel = asString(metadata.get("general.size_label"));
  const paramsMatch = sizeLabel ? /([\d.]+)\s*([BM])/i.exec(sizeLabel) : null;
  const paramsB = paramsMatch ? Number(paramsMatch[1]) / (paramsMatch[2]!.toUpperCase() === "M" ? 1000 : 1) : null;

  const fileType = asNumber(metadata.get("general.file_type"));
  const name = asString(metadata.get("general.name"));
  return {
    name,
    architecture: arch,
    license: asString(metadata.get("general.license")),
    baseModels,
    layerCount,
    maxContext: asNumber(get("context_length")),
    quantization: fileType !== null ? (FILE_TYPES[fileType] ?? `type-${fileType}`) : null,
    paramsB,
    kvCacheBytesPerTokenF16: kvBytes,
    isEmbedding: get("pooling_type") !== undefined || /embed/i.test(name ?? ""),
    tokenizer: asString(metadata.get("tokenizer.ggml.pre")),
  };
}
