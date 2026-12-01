/**
 * git 실행 강화 – 저장소 설정을 통한 임의 프로그램 실행 차단 (설계서 §8.4 실행 격리 보강)
 * =============================================================================
 * 정책 엔진(findUnsafeGitOption)이 명령줄의 위험 옵션을 막아도, 작업 폴더의 저장소 설정
 * (.git/config, .git/info/attributes, .gitattributes)은 공격자가 미리 심어 둘 수 있다.
 * 그러면 자동 실행(auto)되는 "git status / git diff / git log"만으로도 아래 경로로 프로그램이 실행된다.
 *   - core.fsmonitor        : 상태 확인 때마다 실행되는 감시 훅
 *   - diff.external, diff.<드라이버>.command / textconv (.gitattributes의 diff=드라이버)
 *   - filter.<드라이버>.clean / smudge / process (.gitattributes의 filter=드라이버)
 *   - core.hooksPath·.git/hooks (status가 인덱스를 다시 쓸 때 post-index-change 훅)
 *   - core.pager / pager.<명령>, core.editor, gpg.program(log.showSignature), alias.<이름>=!명령
 *   - 원격 객체 지연 가져오기(partial clone)·protocol.ext 등 전송 경로
 *
 * 대응 (명령줄 -c 와 GIT_CONFIG_COUNT 환경변수는 저장소 설정보다 우선한다)
 *   1) 환경변수: 시스템·전역 설정 무시, 페이저·편집기·암호 입력 끔, 지연 가져오기 끔,
 *      GIT_CONFIG_COUNT로 안전 설정 주입 (PowerShell·cmd 방식이나 npm 스크립트 안의 git에도 적용됨)
 *   2) 명령줄(direct 방식): --no-pager, -c 안전 설정, diff/log/show에 --no-ext-diff --no-textconv,
 *      status/diff/log/show에 --ignore-submodules=all (하위 모듈 저장소의 설정은 미리 검사할 수 없으므로)
 *   3) 저장소 설정 사전 검사(readRepoConfigKeys): 이름이 정해지지 않은 드라이버(filter.X·diff.X·merge.X)와
 *      alias·protocol 설정을 찾아 빈 값/never로 덮어쓴다. 빈 명령은 실행되지 않고 실패하므로 안전하다.
 *
 * 이 파일의 함수는 (readRepoConfigKeys 제외) 입력만으로 결과가 정해지는 순수 함수라 단위 테스트한다.
 */
import { execFile } from "node:child_process";
import { ToolError } from "../tool-error";
import { normalizeProgram } from "./command-parser";

/** 운영체제의 빈 장치 (전역 설정 파일·훅 폴더를 "아무것도 없음"으로 가리킬 때 사용) */
export const GIT_NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

/** 사전 검사로 덮어쓸 드라이버·별칭 이름 수 상한 (환경변수 크기 폭주로 실행이 깨지는 것을 막음) */
const MAX_REPO_OVERRIDES = 500;
/** 저장소 설정 사전 검사 제한 시간(ms) */
const PRESCAN_TIMEOUT_MS = 10_000;

export type GitConfigPair = readonly [key: string, value: string];

/** 실행 파일이 git인가 (git, git.exe, C:\Git\cmd\git.exe, /usr/bin/git …) */
export function isGitProgram(program: string | undefined): boolean {
  return program !== undefined && normalizeProgram(program) === "git";
}

/**
 * 항상 주입하는 안전 설정.
 * protocol.allow=never만으로는 부족하다: 저장소 설정의 protocol.<이름>.allow가 더 우선하므로 개별 프로토콜도 덮는다.
 */
export function gitSafeConfig(nullDevice: string = GIT_NULL_DEVICE): GitConfigPair[] {
  return [
    ["core.fsmonitor", "false"],
    ["core.pager", "cat"],
    ["core.hooksPath", nullDevice],
    ["core.askPass", ""],
    ["diff.external", ""],
    ["credential.helper", ""],
    ["protocol.allow", "never"],
    ...["file", "ext", "fd", "ssh", "git", "http", "https", "ftp", "ftps"].map((name): GitConfigPair => [`protocol.${name}.allow`, "never"]),
    ["log.showSignature", "false"],
    // 사용자가 --show-signature를 직접 주는 경우에도 저장소가 지정한 프로그램 대신 기본 프로그램을 쓴다.
    ["gpg.program", "gpg"],
    ["gpg.ssh.program", "ssh-keygen"],
    ["gpg.x509.program", "gpgsm"],
    ["diff.ignoreSubmodules", "all"],
    ["status.submoduleSummary", "false"],
    ["submodule.recurse", "false"],
  ];
}

/**
 * 저장소 설정 키 목록(git config --name-only)에서 덮어쓸 설정을 만든다.
 * 키 형식: section.subsection.variable (subsection에는 '.'이 들어갈 수 있어 마지막 '.'으로 나눈다)
 * @throws ToolError(POLICY_DENIED) 작업 폴더 밖을 가리키는 core.worktree, 비정상적으로 많은 드라이버
 */
export function repoConfigOverrides(keys: readonly string[]): GitConfigPair[] {
  const overrides = new Map<string, string>();
  for (const raw of keys) {
    const key = raw.trim();
    const first = key.indexOf(".");
    const last = key.lastIndexOf(".");
    if (first <= 0 || last === key.length - 1) continue;
    const section = key.slice(0, first).toLowerCase();
    const variable = key.slice(last + 1).toLowerCase();

    if (section === "core" && first === last && variable === "worktree") {
      // core.worktree는 작업 트리를 다른 폴더로 돌려 작업 폴더 밖 파일을 읽게 만든다.
      throw new ToolError("POLICY_DENIED", "저장소 설정에 core.worktree가 있어 git을 실행하지 않습니다(작업 폴더 밖 접근 가능).");
    }
    if (section === "alias") {
      // alias.X = "!명령" → 쉘 명령 실행. 빈 별칭은 실행되지 않고 오류로 끝난다.
      overrides.set(key, "");
      continue;
    }
    if (first === last) continue; // 아래는 모두 하위 구역(드라이버 이름)이 있는 키
    const prefix = key.slice(0, last); // section.subsection
    if (section === "filter") {
      for (const name of ["clean", "smudge", "process"]) overrides.set(`${prefix}.${name}`, "");
      overrides.set(`${prefix}.required`, "false");
    } else if (section === "diff") {
      for (const name of ["textconv", "command"]) overrides.set(`${prefix}.${name}`, "");
    } else if (section === "merge") {
      overrides.set(`${prefix}.driver`, "");
    } else if (section === "protocol" && variable === "allow") {
      overrides.set(key, "never");
    }
  }
  if (overrides.size > MAX_REPO_OVERRIDES) {
    throw new ToolError("POLICY_DENIED", `저장소 설정의 드라이버·별칭이 너무 많아(${overrides.size}개) git을 실행하지 않습니다.`);
  }
  return [...overrides.entries()];
}

/**
 * git용 환경변수 강화 (순수 함수 – 입력 env는 바꾸지 않고 새 객체를 돌려준다)
 * 기존 GIT_* 변수는 모두 지운다(GIT_DIR·GIT_EXTERNAL_DIFF·GIT_CONFIG_PARAMETERS 등으로 우회 방지).
 */
export function hardenGitEnv(
  env: Readonly<Record<string, string | undefined>>,
  extraConfig: readonly GitConfigPair[] = [],
  nullDevice: string = GIT_NULL_DEVICE,
): NodeJS.ProcessEnv {
  // NODE_ENV는 Next.js 타입 정의상 필수 항목이라 먼저 채운다(입력 env에 있으면 아래 반복에서 그 값으로 덮임).
  const result: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV };
  for (const [key, value] of Object.entries(env)) {
    if (/^GIT_/i.test(key) || /^(PAGER|SSH_ASKPASS|EDITOR|VISUAL)$/i.test(key)) continue;
    result[key] = value;
  }
  Object.assign(result, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: nullDevice,
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    PAGER: "cat",
    // 빈 문자열이면 core.askPass·SSH_ASKPASS까지 무시하고 묻지 않는다(prompt.c).
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    // ":"는 git이 편집기를 띄우지 않는 특수 값 (core.editor·sequence.editor 무력화)
    GIT_EDITOR: ":",
    GIT_SEQUENCE_EDITOR: ":",
    GIT_NO_LAZY_FETCH: "1",
    GIT_PROTOCOL_FROM_USER: "0",
  });
  const config = [...gitSafeConfig(nullDevice), ...extraConfig];
  result.GIT_CONFIG_COUNT = String(config.length);
  config.forEach(([key, value], index) => {
    result[`GIT_CONFIG_KEY_${index}`] = key;
    result[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return result;
}

/** 외부 diff·textconv를 끌 하위 명령 */
const DIFF_SUBCOMMANDS = new Set(["diff", "log", "show", "whatchanged"]);
/** 하위 모듈을 무시할 하위 명령 */
const SUBMODULE_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "whatchanged"]);
/** 값을 다음 단어로 받는 git 전역 옵션 (하위 명령 위치 찾기용) */
const GLOBAL_OPTIONS_WITH_VALUE = new Set(["--namespace", "--super-prefix", "-C", "-c", "--git-dir", "--work-tree", "--exec-path", "--config-env"]);

/**
 * git 인자·환경변수 강화 (direct 방식 전용, 순수 함수)
 * @param args 실행 파일 뒤의 인자 (git status --short → ["status", "--short"])
 * @returns 실제로 넘길 인자와 환경변수
 */
export function hardenGitInvocation(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  options: { extraConfig?: readonly GitConfigPair[]; nullDevice?: string } = {},
): { args: string[]; env: NodeJS.ProcessEnv } {
  const nullDevice = options.nullDevice ?? GIT_NULL_DEVICE;

  // 하위 명령 위치 (전역 옵션 건너뛰기)
  let index = 0;
  while (index < args.length && args[index]!.startsWith("-")) {
    index += GLOBAL_OPTIONS_WITH_VALUE.has(args[index]!) ? 2 : 1;
  }
  const subcommand = args[index]?.toLowerCase();
  const tail = [...args];
  if (subcommand !== undefined) {
    // "--"·"--end-of-options" 뒤는 경로·리비전이므로 그 앞에 넣는다. 뒤에 둘수록 우선하므로 사용자의 앞선 옵션도 덮는다.
    let insertAt = tail.findIndex((token, i) => i > index && (token === "--" || token === "--end-of-options"));
    if (insertAt < 0) insertAt = tail.length;
    const extra: string[] = [];
    if (DIFF_SUBCOMMANDS.has(subcommand)) extra.push("--no-ext-diff", "--no-textconv");
    if (SUBMODULE_SUBCOMMANDS.has(subcommand)) extra.push("--ignore-submodules=all");
    tail.splice(insertAt, 0, ...extra);
  }

  const globals = ["--no-pager", ...gitSafeConfig(nullDevice).flatMap(([key, value]) => ["-c", `${key}=${value}`])];
  return {
    args: [...globals, ...tail],
    env: hardenGitEnv(env, options.extraConfig ?? [], nullDevice),
  };
}

/**
 * 저장소 설정 키 목록 읽기 (git config --list --name-only -z, include 포함)
 * 설정 읽기는 프로그램을 실행하지 않는다. 그래도 강화한 환경변수로 실행한다.
 * 읽기에 실패하면(설정 손상 등) 안전을 확인할 수 없으므로 실행을 거부한다.
 */
export function readRepoConfigKeys(gitPath: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  if (/\.(cmd|bat)$/i.test(gitPath)) {
    return Promise.reject(new ToolError("EXECUTION_ERROR", "git이 배치 파일(.cmd/.bat)로 설치되어 있어 저장소 설정을 검사할 수 없습니다. git.exe가 PATH에 오도록 하세요."));
  }
  return new Promise((resolve, reject) => {
    execFile(
      gitPath,
      ["--no-pager", "config", "--list", "--name-only", "-z"],
      { cwd, env: hardenGitEnv(env), windowsHide: true, timeout: PRESCAN_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          reject(new ToolError("EXECUTION_ERROR", `저장소 설정을 확인하지 못해 git을 실행하지 않습니다: ${(stderr || error.message).trim()}`));
          return;
        }
        resolve(stdout.split("\0").filter((key) => key.length > 0));
      },
    );
  });
}
