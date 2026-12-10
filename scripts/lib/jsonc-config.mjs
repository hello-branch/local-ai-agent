/**
 * 설정 파일(config/agent.config.jsonc) 읽기 – 운영 스크립트 공용
 * =============================================================================
 * 폐쇄망 반입본에는 프로젝트 node_modules가 없으므로 JSONC를 직접 해석한다.
 * (scripts/server.mjs, scripts/reset-admin-password.mjs)
 */
import fs from "node:fs";
import path from "node:path";

/** 문자열 밖의 // 주석, /* *\/ 주석, 닫는 괄호 앞 쉼표를 제거한다. */
export function stripJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** 설정 파일 경로 (LAA_CONFIG_PATH 환경변수 또는 config/agent.config.jsonc) */
export function configFilePath(appRoot) {
  return path.resolve(appRoot, process.env.LAA_CONFIG_PATH ?? "config/agent.config.jsonc");
}

/** 설정 파일을 읽어 객체로 돌려준다. 읽기·해석 실패는 예외 */
export function readJsoncFile(file) {
  return JSON.parse(stripJsonc(fs.readFileSync(file, "utf8")));
}

/** DB 파일 절대 경로 (paths.databaseFile, 기본 data/app.db) */
export function databaseFilePath(appRoot, config) {
  return path.resolve(appRoot, config?.paths?.databaseFile ?? "data/app.db");
}
