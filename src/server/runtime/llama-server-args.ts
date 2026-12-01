/**
 * llama-server 실행 인자 생성
 * =============================================================================
 * 설정값과 계산 결과로 llama-server 명령줄 인자를 만든다. (설계서 §10.5)
 * 순수 함수로 분리해 두어 단위 테스트로 인자 조합을 검증할 수 있다.
 *
 * 예) 현재 PC(GTX 1650), 품질 모드, 단일 사용자
 *   llama-server -m data/models/llama-3.1-8b-instruct-Q4_K_M.gguf
 *     --host 127.0.0.1 --port 8081 -c 8192 --parallel 1 -ngl 20 -t 6
 *     --jinja --flash-attn on --cache-type-k q8_0 --cache-type-v q8_0 --cache-reuse 256
 *
 * ※ 플래그 이름은 llama.cpp 버전에 따라 바뀔 수 있다. 반입한 버전의 `llama-server --help`로
 *   확인하고, 맞지 않으면 설정의 runtime.extraArgs나 이 파일을 조정한다.
 */
import { randomBytes } from "node:crypto";
import type { AgentConfig } from "@/shared/schemas/config";

/** 로그에 남길 때 API 키 값 대신 쓰는 문자열 */
const MASKED = "***";

/**
 * llama-server 실행마다 새로 만드는 API 키
 * llama-server는 API 키가 없으면 모든 CORS 출처를 허용하므로, 같은 PC 브라우저의 아무 웹 페이지나
 * 127.0.0.1:8081~8083에 직접 요청해 앱의 인증·한도·감사 기록을 우회할 수 있다.
 * 앱이 프로세스를 직접 띄울 때 무작위 키를 걸어 두면 앱(Provider)만 호출할 수 있다.
 * (/health는 llama-server가 인증 없이 허용하므로 준비 확인은 그대로 동작한다)
 */
export function createLlamaApiKey(): string {
  return randomBytes(32).toString("hex");
}

/**
 * 로그용 인자 문자열: --api-key 값은 가린다.
 * "--api-key 값" / "--api-key=값" 두 형식을 모두 처리한다(관리자가 extraArgs로 넣은 경우 포함).
 */
export function formatArgsForLog(args: readonly string[]): string {
  const masked: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--api-key" && i + 1 < args.length) {
      masked.push(arg, MASKED);
      i += 1;
    } else if (arg.startsWith("--api-key=")) {
      masked.push(`--api-key=${MASKED}`);
    } else {
      masked.push(arg);
    }
  }
  return masked.join(" ");
}

export interface LlamaServerArgsInput {
  /** GGUF 파일 절대 경로 */
  modelFile: string;
  runtime: AgentConfig["runtime"];
  /** 슬롯당 컨텍스트 */
  contextPerSlot: number;
  /** 동시 슬롯 수 */
  slots: number;
  /** GPU 레이어 수 (CPU 백엔드면 0) */
  nGpuLayers: number;
  /** 추론 스레드 수 */
  threads: number;
  /** [Phase 4] 이미지 입력용 프로젝터(mmproj) 절대 경로. 있으면 VLM 보정에 쓸 수 있다. */
  mmprojFile?: string | null;
  /** 요청 인증 키 (앱이 프로세스를 관리할 때만). 없으면 llama-server가 인증 없이 열린다. */
  apiKey?: string | null;
}

export function buildLlamaServerArgs(input: LlamaServerArgsInput): string[] {
  const { modelFile, runtime, contextPerSlot, slots, nGpuLayers, threads, mmprojFile, apiKey } = input;

  const args = [
    // 모델 파일
    "-m", modelFile,
    // 보안: 외부에서 직접 접속하지 못하도록 로컬 주소에만 바인딩 (설계서 §8.5)
    "--host", runtime.host,
    "--port", String(runtime.port),
    // -c는 "전체" 컨텍스트이며 슬롯 수로 나뉜다. (예: 16384 / 2슬롯 = 슬롯당 8192)
    "-c", String(contextPerSlot * slots),
    "--parallel", String(slots),
    // GPU에 올릴 레이어 수 (0이면 CPU만 사용)
    "-ngl", String(nGpuLayers),
    // CPU 추론 스레드 수 (물리 코어 수 권장)
    "-t", String(threads),
  ];

  // 보안: 앱(Provider)만 호출할 수 있도록 실행마다 만든 키로 인증을 건다. (로그에는 formatArgsForLog로 가림)
  if (apiKey) args.push("--api-key", apiKey);

  // [Phase 4] 이미지 입력(멀티모달): 모델과 짝이 되는 mmproj 파일
  if (mmprojFile) args.push("--mmproj", mmprojFile);

  // 모델 고유 chat template으로 Tool 호출(tool_calls) 처리
  if (runtime.jinja) args.push("--jinja");

  // Flash Attention (q8_0 KV 캐시에 필요)
  args.push("--flash-attn", runtime.flashAttn);

  // KV 캐시 양자화: 메모리 사용량을 약 절반으로 줄인다.
  if (runtime.kvCacheType === "q8_0") {
    args.push("--cache-type-k", "q8_0", "--cache-type-v", "q8_0");
  }

  // 프롬프트 앞부분이 같으면 KV 캐시 재사용 (CPU 환경 prefill 시간 단축)
  if (runtime.cacheReuse > 0) args.push("--cache-reuse", String(runtime.cacheReuse));

  // 관리자가 지정한 추가 인자는 마지막에 붙여 위 기본값을 덮어쓸 수 있게 한다.
  args.push(...runtime.extraArgs);
  return args;
}
