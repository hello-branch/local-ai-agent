/**
 * 애플리케이션 경로 도우미
 * =============================================================================
 * 설정 파일에 적힌 상대 경로(data/models, bin/... 등)를 절대 경로로 바꾼다.
 *
 * 기준 폴더(앱 루트) 결정 순서
 *   1) 환경변수 LAA_APP_ROOT
 *   2) 현재 작업 디렉터리(process.cwd()) – `npm run dev` / `npm start`는 프로젝트 루트에서 실행됨
 *
 * standalone 빌드(.next/standalone/server.js)를 다른 위치에서 실행할 때는
 * LAA_APP_ROOT를 지정해 data/, bin/, config/ 폴더를 찾게 한다.
 */
import path from "node:path";

/** 앱 루트 절대 경로 */
export function getAppRoot(): string {
  const fromEnv = process.env.LAA_APP_ROOT;
  return fromEnv && fromEnv.trim().length > 0 ? path.resolve(fromEnv) : process.cwd();
}

/**
 * 앱 루트 기준으로 경로를 절대 경로로 바꾼다.
 * 이미 절대 경로(C:\... 등)면 그대로 정규화만 한다.
 */
export function resolveFromRoot(relativeOrAbsolute: string): string {
  return path.isAbsolute(relativeOrAbsolute)
    ? path.normalize(relativeOrAbsolute)
    : path.resolve(getAppRoot(), relativeOrAbsolute);
}

/** 설정 파일 경로 (LAA_CONFIG_PATH 또는 config/agent.config.jsonc) */
export function getConfigPath(): string {
  return resolveFromRoot(process.env.LAA_CONFIG_PATH ?? "config/agent.config.jsonc");
}

/** 모델 목록 파일 경로 (LAA_MODELS_PATH 또는 config/models.jsonc) */
export function getModelsPath(): string {
  return resolveFromRoot(process.env.LAA_MODELS_PATH ?? "config/models.jsonc");
}
