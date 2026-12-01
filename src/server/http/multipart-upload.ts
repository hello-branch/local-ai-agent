/**
 * multipart/form-data 업로드 스트리밍 파서 (Controller 보조)
 * =============================================================================
 * request.formData()는 본문 전체를 메모리에 올린다. 파일당 100MB × 10개면 최악의 경우 1GB가
 * 한 요청에 쌓이므로, busboy로 본문을 "흘려 읽으며" 파일마다 디스크의 임시 파일에 바로 쓴다.
 *
 * 한도 (넘는 순간 본문 읽기를 멈추고 오류 – 끝까지 받아 놓고 거르지 않는다)
 *   - 파일당 크기 : maxFileBytes (busboy limits.fileSize → 'limit' 이벤트)
 *   - 파일 수     : maxFiles     (busboy limits.files → 'filesLimit' 이벤트)
 *   - 요청 전체   : maxFileBytes × maxFiles + 여유분. Content-Length로 먼저 거르고,
 *                   Content-Length가 없거나(chunked) 거짓이어도 실제로 읽은 바이트를 세어 막는다.
 *
 * 임시 파일
 *   - tempDir(설정 데이터 폴더 아래 tmp/uploads)에 만든다. OS 임시 폴더가 아니라 같은 볼륨에 두어
 *     DocumentService가 보관 폴더로 옮길 때 복사 없이 rename만 하도록 하기 위함이다.
 *   - 오류·중단 시 이 모듈이 지운다. 성공 시에는 호출자가 처리 후 cleanup()을 부른다.
 *     (DocumentService가 이미 옮긴 파일은 없으므로 cleanup은 남은 것만 지운다)
 */
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import busboy from "busboy";
import { AppError, errorMessage, isAppError } from "../errors";

const MB = 1024 * 1024;
/** multipart 경계·헤더·일반 필드 등 파일 외 여유분 */
const MULTIPART_OVERHEAD_BYTES = 1 * MB;
/** 일반 필드(collectionId 등) 1개의 최대 크기 */
const MAX_FIELD_BYTES = 64 * 1024;
/** 일반 필드 최대 개수 */
const MAX_FIELDS = 20;
/** 이전 실행이 비정상 종료되어 남은 임시 파일을 지우는 기준 (24시간) */
const STALE_TEMP_MS = 24 * 60 * 60_000;
/** 임시 파일 확장자 (정리 대상 구분용) */
const TEMP_SUFFIX = ".upload";

export interface MultipartUploadOptions {
  /** 임시 파일 폴더 (없으면 만든다) */
  tempDir: string;
  /** 파일 1개 최대 바이트 */
  maxFileBytes: number;
  /** 요청 1건의 최대 파일 수 */
  maxFiles: number;
  /** 파일을 담는 필드 이름 (그 밖의 파일 필드는 무시) */
  fileFieldName: string;
}

/** 임시 파일로 받은 업로드 파일 1개 */
export interface UploadedTempFile {
  /** 사용자가 보낸 원래 파일 이름 (경로 정리는 DocumentService가 한다) */
  fileName: string;
  /** 임시 파일 절대 경로 */
  tempPath: string;
  /** 받은 바이트 수 */
  size: number;
}

export interface ParsedMultipartUpload {
  /** 일반 필드 (같은 이름이 여러 번이면 첫 값) */
  fields: Record<string, string>;
  files: UploadedTempFile[];
  /** 남은 임시 파일 삭제 (여러 번 불러도 안전) */
  cleanup: () => Promise<void>;
}

/** 파일 한도 안내 문구 (예: "파일당 최대 100MB, 한 번에 최대 10개") */
function limitText(options: MultipartUploadOptions): string {
  return `파일당 최대 ${Math.floor(options.maxFileBytes / MB)}MB, 한 번에 최대 ${options.maxFiles}개`;
}

/** 오래된 임시 파일 정리 (실패해도 업로드는 계속) */
async function sweepStaleTempFiles(tempDir: string, now: number): Promise<void> {
  try {
    const entries = await fs.readdir(tempDir, { withFileTypes: true });
    await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(TEMP_SUFFIX))
        .map(async (entry) => {
          const filePath = path.join(tempDir, entry.name);
          const stat = await fs.stat(filePath);
          if (now - stat.mtimeMs > STALE_TEMP_MS) await fs.rm(filePath, { force: true });
        }),
    );
  } catch {
    // 정리는 부가 작업이므로 무시한다.
  }
}

/** 임시 파일 삭제 (이미 옮겨졌거나 없으면 무시) */
async function removeTempFiles(files: readonly { tempPath: string }[]): Promise<void> {
  await Promise.all(files.map((file) => fs.rm(file.tempPath, { force: true }).catch(() => undefined)));
}

/**
 * multipart 요청을 스트리밍으로 읽어 파일을 임시 파일로 저장한다.
 * 한도 초과·형식 오류·클라이언트 중단 시 지금까지 만든 임시 파일을 지우고 AppError를 던진다.
 */
export async function parseMultipartUpload(request: Request, options: MultipartUploadOptions): Promise<ParsedMultipartUpload> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data/i.test(contentType)) {
    throw new AppError("VALIDATION_ERROR", "multipart/form-data 형식으로 파일을 보내야 합니다.");
  }
  const maxBodyBytes = options.maxFileBytes * options.maxFiles + MULTIPART_OVERHEAD_BYTES;
  const tooLarge = () => new AppError("VALIDATION_ERROR", `업로드 요청이 너무 큽니다(${limitText(options)}).`);
  // 본문을 읽기 전에 선언된 크기로 먼저 거른다. (거짓일 수 있으므로 읽는 중에도 다시 센다)
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBodyBytes) throw tooLarge();
  if (!request.body) throw new AppError("VALIDATION_ERROR", "업로드할 파일이 없습니다.");

  let parser: busboy.Busboy;
  try {
    parser = busboy({
      headers: { "content-type": contentType },
      // 한글 파일 이름: filename 매개변수의 기본 문자셋을 UTF-8로 본다. (브라우저는 UTF-8로 보낸다)
      defParamCharset: "utf8",
      limits: {
        fileSize: options.maxFileBytes,
        files: options.maxFiles,
        fields: MAX_FIELDS,
        fieldSize: MAX_FIELD_BYTES,
        parts: options.maxFiles + MAX_FIELDS,
      },
    });
  } catch {
    // boundary가 없는 등 헤더가 잘못된 경우
    throw new AppError("VALIDATION_ERROR", "multipart/form-data 형식으로 파일을 보내야 합니다.");
  }

  await fs.mkdir(options.tempDir, { recursive: true });
  void sweepStaleTempFiles(options.tempDir, Date.now());

  // Route Handler의 본문은 Web ReadableStream이므로 Node 스트림으로 바꿔 busboy에 연결한다.
  const source = Readable.fromWeb(request.body as unknown as NodeWebReadableStream<Uint8Array>);
  const fields: Record<string, string> = {};
  const files: UploadedTempFile[] = [];
  /** 진행 중인 파일 스트림 (실패 시 강제로 끊어 임시 파일 쓰기를 멈춘다) */
  const activeStreams = new Set<Readable>();
  /** 파일별 디스크 쓰기 완료 약속 */
  const writes: Promise<void>[] = [];

  return new Promise<ParsedMultipartUpload>((resolve, reject) => {
    let settled = false;

    /** 한 번만 끝낸다: 실패면 본문 읽기를 멈추고 임시 파일을 지운 뒤 reject */
    const finish = (failure: AppError | null): void => {
      if (settled) return;
      settled = true;
      request.signal.removeEventListener("abort", onAbort);
      if (failure) {
        // 더 읽지 않는다: 원본 스트림을 끊으면 클라이언트 업로드도 중단된다.
        source.unpipe();
        source.destroy();
        for (const stream of activeStreams) stream.destroy(failure);
      }
      void Promise.allSettled(writes).then(async (results) => {
        const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
        const error =
          failure ??
          (rejected
            ? isAppError(rejected.reason)
              ? rejected.reason
              : new AppError("INTERNAL_ERROR", `업로드 파일을 저장하지 못했습니다: ${errorMessage(rejected.reason)}`)
            : null);
        if (error) {
          await removeTempFiles(files);
          reject(error);
          return;
        }
        resolve({ fields, files, cleanup: () => removeTempFiles(files) });
      });
    };

    const onAbort = () => finish(new AppError("VALIDATION_ERROR", "업로드가 중단되었습니다."));
    request.signal.addEventListener("abort", onAbort, { once: true });

    // 요청 전체 크기 상한: 실제로 읽은 바이트를 센다.
    let received = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
        received += chunk.length;
        if (received > maxBodyBytes) {
          finish(tooLarge());
          callback();
          return;
        }
        callback(null, chunk);
      },
    });

    parser.on("file", (fieldName, stream, info) => {
      // 실패 후 남은 파트, 다른 이름의 파일 필드, 파일을 고르지 않은 빈 입력은 읽고 버린다.
      if (settled || fieldName !== options.fileFieldName || !info.filename) {
        stream.resume();
        return;
      }
      const entry: UploadedTempFile = {
        fileName: info.filename,
        tempPath: path.join(options.tempDir, `${randomUUID()}${TEMP_SUFFIX}`),
        size: 0,
      };
      files.push(entry);
      activeStreams.add(stream);
      stream.on("data", (chunk: Buffer) => {
        entry.size += chunk.length;
      });
      // 파일당 한도: 넘는 순간 요청 전체를 중단한다. (나머지를 다 받아 버리는 낭비를 막음)
      stream.on("limit", () => {
        finish(new AppError("VALIDATION_ERROR", `파일이 너무 큽니다(최대 ${Math.floor(options.maxFileBytes / MB)}MB).`));
      });
      writes.push(
        pipeline(stream, createWriteStream(entry.tempPath)).finally(() => {
          activeStreams.delete(stream);
        }),
      );
    });

    parser.on("field", (name, value, info) => {
      if (info.valueTruncated || info.nameTruncated) {
        finish(new AppError("VALIDATION_ERROR", `입력 값이 너무 깁니다: ${name.slice(0, 50)}`));
        return;
      }
      if (!(name in fields)) fields[name] = value;
    });

    parser.on("filesLimit", () => {
      finish(new AppError("VALIDATION_ERROR", `한 번에 최대 ${options.maxFiles}개 파일까지 올릴 수 있습니다.`));
    });
    parser.on("fieldsLimit", () => finish(new AppError("VALIDATION_ERROR", "입력 항목이 너무 많습니다.")));
    parser.on("partsLimit", () => finish(new AppError("VALIDATION_ERROR", "입력 항목이 너무 많습니다.")));
    parser.on("error", () => {
      finish(new AppError("VALIDATION_ERROR", "multipart/form-data 형식으로 파일을 보내야 합니다."));
    });
    // 본문을 끝까지 해석함 → 파일 쓰기가 모두 끝나면 성공
    parser.on("close", () => finish(null));

    // 클라이언트 연결 끊김 등 원본 스트림 오류 (finish에서 직접 끊은 경우는 settled라 무시됨)
    source.on("error", () => finish(new AppError("VALIDATION_ERROR", "업로드가 중단되었습니다.")));
    counter.on("error", () => finish(new AppError("VALIDATION_ERROR", "업로드가 중단되었습니다.")));

    if (request.signal.aborted) {
      onAbort();
      return;
    }
    source.pipe(counter).pipe(parser);
  });
}
