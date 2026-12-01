/**
 * /api/documents – 문서 목록·업로드
 * =============================================================================
 * GET  : ?collectionId=… 로 컬렉션별 목록 (생략하면 전체). 처리 상태·OCR 검토 수 포함
 * POST : multipart/form-data
 *          collectionId : 컬렉션 ID
 *          files        : 파일(여러 개 가능)
 *        크기 한도: 파일당 rag.maxUploadMb, 요청당 최대 rag.maxFilesPerUpload개(기본 10).
 *        본문은 메모리에 올리지 않고 흘려 읽으며(busboy) 파일마다 데이터 폴더의 임시 파일에 바로 쓴다.
 *        한도를 넘는 순간 읽기를 멈추고 임시 파일을 지운다. (src/server/http/multipart-upload.ts)
 *        파일마다 결과를 돌려준다. 일부 실패(형식·중복 등)해도 나머지는 등록된다.
 *        등록된 문서는 백그라운드에서 파싱·OCR·색인된다(GET으로 상태 확인).
 */
import { z } from "zod";
import type { DocumentInfo } from "@/shared/schemas/document";
import { getContainer } from "@/server/container";
import { AppError, errorMessage } from "@/server/errors";
import { handleRoute, ok } from "@/server/http/api-response";
import { requireUser } from "@/server/http/auth";
import { parseMultipartUpload } from "@/server/http/multipart-upload";

// busboy·fs 스트림을 쓰므로 Edge가 아닌 Node 런타임에서 실행해야 한다.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const collectionId = new URL(request.url).searchParams.get("collectionId") ?? undefined;
    return ok(getContainer().documentService.listDocuments(user, collectionId));
  });
}

/** 파일별 업로드 결과 */
type UploadResult = { fileName: string; ok: true; document: DocumentInfo } | { fileName: string; ok: false; error: string };

const MB = 1024 * 1024;

export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const { user } = requireUser(request);
    const { documentService, configService } = getContainer();
    const { maxUploadMb, maxFilesPerUpload } = configService.get().rag;
    const upload = await parseMultipartUpload(request, {
      tempDir: configService.getPaths().uploadTmpDir,
      maxFileBytes: maxUploadMb * MB,
      maxFiles: maxFilesPerUpload,
      fileFieldName: "files",
    });
    // 처리 결과와 관계없이(성공 시에는 이미 옮겨진 파일을 제외한) 남은 임시 파일을 지운다.
    try {
      const collectionId = z.string().min(1).parse(upload.fields.collectionId);
      if (upload.files.length === 0) throw new AppError("VALIDATION_ERROR", "업로드할 파일이 없습니다.");

      const results: UploadResult[] = [];
      for (const file of upload.files) {
        try {
          const document = await documentService.uploadFromFile(user, collectionId, file.fileName, file.tempPath);
          results.push({ fileName: file.fileName, ok: true, document });
        } catch (error) {
          results.push({ fileName: file.fileName, ok: false, error: errorMessage(error) });
        }
      }
      return ok(results, 201);
    } finally {
      await upload.cleanup();
    }
  });
}
