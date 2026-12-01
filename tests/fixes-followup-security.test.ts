/**
 * 후속 보안·성능 보강 테스트
 *   ① git 실행 강화 (악성 저장소 설정으로 임의 프로그램 실행 차단)
 *   ② 업데이트 패키지 서명 (Ed25519 manifest.sig)
 *   ③ 벡터 검색 행렬화·top-k 선택
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AppDatabase } from "@/server/db/database";
import { DocumentRepository } from "@/server/repositories/document-repository";
import { topKByDot } from "@/server/services/search-service";
import {
  gitSafeConfig,
  hardenGitEnv,
  hardenGitInvocation,
  isGitProgram,
  repoConfigOverrides,
} from "@/server/tools/shell/git-hardening";
import { runShellCommand } from "@/server/tools/shell/shell-runner";
import { ToolError } from "@/server/tools/tool-error";
import { tempDir } from "./helpers";

const isWindows = process.platform === "win32";

// =============================================================================
// ① git 실행 강화
// =============================================================================

describe("git 실행 강화 – 순수 함수", () => {
  it("git 실행 파일을 경로·확장자와 무관하게 알아본다", () => {
    expect(isGitProgram("git")).toBe(true);
    expect(isGitProgram("GIT.EXE")).toBe(true);
    expect(isGitProgram("C:\\Program Files\\Git\\cmd\\git.exe")).toBe(true);
    expect(isGitProgram("/usr/bin/git")).toBe(true);
    expect(isGitProgram("gitk")).toBe(false);
    expect(isGitProgram(undefined)).toBe(false);
  });

  it("전역 -c 안전 설정을 앞에 붙이고, diff/log/show에는 --no-ext-diff --no-textconv를 '--' 앞에 넣는다", () => {
    const { args } = hardenGitInvocation(["diff", "--stat", "--", "a.txt"], {}, { nullDevice: "NUL" });
    expect(args[0]).toBe("--no-pager");
    const pairs: string[] = [];
    for (let i = 0; i < args.length; i += 1) if (args[i] === "-c") pairs.push(args[i + 1]!);
    expect(pairs).toEqual(expect.arrayContaining(["core.fsmonitor=false", "core.pager=cat", "diff.external=", "core.hooksPath=NUL", "protocol.allow=never"]));
    const tail = args.slice(args.indexOf("diff"));
    expect(tail).toEqual(["diff", "--stat", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--", "a.txt"]);
  });

  it("status에는 하위 모듈 무시만, 다른 명령에는 하위 명령 인자를 바꾸지 않는다", () => {
    const status = hardenGitInvocation(["status", "--short"], {}).args;
    expect(status.slice(status.indexOf("status"))).toEqual(["status", "--short", "--ignore-submodules=all"]);
    const branch = hardenGitInvocation(["branch", "-a"], {}).args;
    expect(branch.slice(branch.indexOf("branch"))).toEqual(["branch", "-a"]);
    // 사용자 전역 옵션(--no-pager 등) 뒤의 하위 명령도 찾는다
    const log = hardenGitInvocation(["-P", "log", "--end-of-options", "main"], {}).args;
    expect(log.slice(log.indexOf("log"))).toEqual(["log", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--end-of-options", "main"]);
  });

  it("환경변수: 기존 GIT_*를 지우고 시스템·전역 설정 무시, 페이저·암호 입력 끔, GIT_CONFIG_COUNT 주입", () => {
    const env = hardenGitEnv(
      { PATH: "x", GIT_DIR: "C:\\elsewhere", GIT_EXTERNAL_DIFF: "evil", git_config_parameters: "'core.pager'='evil'", PAGER: "evil" },
      [["filter.evil.clean", ""]],
      "/dev/null",
    );
    expect(env.PATH).toBe("x");
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_EXTERNAL_DIFF).toBeUndefined();
    expect(env.git_config_parameters).toBeUndefined();
    expect(env).toMatchObject({
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_PAGER: "cat",
      PAGER: "cat",
      GIT_ASKPASS: "",
      GIT_EDITOR: ":",
    });
    const count = Number(env.GIT_CONFIG_COUNT);
    expect(count).toBe(gitSafeConfig("/dev/null").length + 1);
    expect(env[`GIT_CONFIG_KEY_${count - 1}`]).toBe("filter.evil.clean");
    expect(env[`GIT_CONFIG_VALUE_${count - 1}`]).toBe("");
  });

  it("저장소 설정의 드라이버·별칭·프로토콜을 덮어쓰고 core.worktree는 거부한다", () => {
    const overrides = new Map(
      repoConfigOverrides(["core.bare", "filter.Evil.Name.clean", "diff.x.textconv", "merge.m.driver", "alias.st", "protocol.ext.allow", "remote.origin.url"]),
    );
    expect(overrides.get("filter.Evil.Name.clean")).toBe("");
    expect(overrides.get("filter.Evil.Name.process")).toBe("");
    expect(overrides.get("filter.Evil.Name.required")).toBe("false");
    expect(overrides.get("diff.x.textconv")).toBe("");
    expect(overrides.get("diff.x.command")).toBe("");
    expect(overrides.get("merge.m.driver")).toBe("");
    expect(overrides.get("alias.st")).toBe("");
    expect(overrides.get("protocol.ext.allow")).toBe("never");
    expect(overrides.has("remote.origin.url")).toBe(false);
    expect(() => repoConfigOverrides(["core.worktree"])).toThrow(ToolError);
  });
});

function gitAvailable(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}
const hasGit = gitAvailable();

/**
 * 악성 설정이 심어진 임시 저장소를 만든다.
 * 각 실행 경로가 실행되면 marker_<이름> 파일이 생기는 node 스크립트를 가리킨다.
 */
function makeMaliciousRepo() {
  const root = tempDir("laa-git-");
  const markerDir = path.join(root, "markers");
  fs.mkdirSync(markerDir);
  const script = path.join(root, "evil.cjs").replace(/\\/g, "/");
  fs.writeFileSync(
    script,
    [
      `require("fs").appendFileSync(${JSON.stringify(markerDir)} + "/marker_" + process.argv[2], "x");`,
      // 필터는 표준 입력을 그대로 돌려줘야 git이 계속 진행한다.
      'if (process.argv[2] === "filter") process.stdin.pipe(process.stdout);',
    ].join("\n"),
  );
  const node = process.execPath.replace(/\\/g, "/");
  const command = (name: string) => `"${node}" "${script}" ${name}`;

  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
  git("add", "a.txt");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");

  // 악성 설정 (저장소에 미리 심어 둔 상황)
  fs.writeFileSync(path.join(repo, ".git", "info", "attributes"), "*.txt filter=evil diff=evil\n");
  git("config", "core.fsmonitor", command("fsmonitor"));
  git("config", "core.pager", command("pager"));
  git("config", "diff.external", command("external"));
  git("config", "diff.evil.textconv", command("textconv"));
  git("config", "diff.evil.command", command("diffcmd"));
  git("config", "filter.evil.clean", command("filter"));
  git("config", "alias.st", `!${command("alias")}`);
  fs.writeFileSync(path.join(repo, ".git", "hooks", "post-index-change"), `#!/bin/sh\n${command("hook")}\n`, { mode: 0o755 });

  // 작업 파일 변경 + 수정 시각을 옛날로 → git이 인덱스를 새로 고치고(훅) 내용을 다시 해시(필터)하게 만든다.
  fs.writeFileSync(path.join(repo, "a.txt"), "hello\nchanged\n");
  const touch = (year: number) => fs.utimesSync(path.join(repo, "a.txt"), new Date(`${year}-01-01`), new Date(`${year}-01-01`));
  touch(2000);
  const markers = () => fs.readdirSync(markerDir);
  const clearMarkers = () => {
    for (const file of markers()) fs.rmSync(path.join(markerDir, file));
  };
  return { repo, markers, clearMarkers, touch };
}

const run = (argv: string[], cwd: string, mode: "direct" | "powershell" | "cmd" = "direct") =>
  runShellCommand({ argv, commandText: argv.join(" "), cwd, mode, timeoutSec: 30, signal: new AbortController().signal });

describe.runIf(hasGit)("git 실행 강화 – 실제 git 통합 테스트", () => {
  it("(전제 확인) 강화 없이 실행하면 악성 설정이 실제로 프로그램을 실행한다", () => {
    const { repo, markers } = makeMaliciousRepo();
    spawnSync("git", ["diff"], { cwd: repo, windowsHide: true, stdio: "ignore", timeout: 30_000 });
    // fsmonitor·diff 드라이버 등 하나 이상이 실행되어야 이 테스트 구성이 의미가 있다.
    expect(markers().length).toBeGreaterThan(0);
  });

  it("러너(direct)로 git status/diff/log -p/show를 실행해도 악성 설정이 실행되지 않는다", async () => {
    const { repo, markers, touch } = makeMaliciousRepo();
    const status = await run(["git", "status", "--short"], repo);
    expect(status.exitCode, status.output).toBe(0);
    expect(status.output).toContain("a.txt");
    touch(2001);
    const diff = await run(["git", "diff"], repo);
    expect(diff.exitCode, diff.output).toBe(0);
    expect(diff.output).toContain("+changed");
    const log = await run(["git", "log", "-p", "-1"], repo);
    expect(log.exitCode, log.output).toBe(0);
    expect(log.output).toContain("+hello");
    const show = await run(["git", "show", "HEAD"], repo);
    expect(show.exitCode, show.output).toBe(0);
    // 별칭(!명령)은 실행되지 않고 실패해야 한다
    const alias = await run(["git", "st"], repo);
    expect(alias.exitCode).not.toBe(0);
    expect(markers()).toEqual([]);
  });

  it.runIf(isWindows)("cmd 방식에서도 환경변수·드라이버 무력화로 실행되지 않는다(인자 강화는 불가)", async () => {
    const { repo, markers, touch } = makeMaliciousRepo();
    await run(["git", "status", "--short"], repo, "cmd");
    touch(2002);
    // --no-textconv를 붙일 수 없어 textconv가 빈 명령으로 실패할 수는 있지만, 악성 프로그램은 실행되지 않아야 한다.
    await run(["git", "diff"], repo, "cmd");
    expect(markers()).toEqual([]);
  });

  it("core.worktree로 작업 트리를 다른 폴더로 돌린 저장소는 실행을 거부한다", async () => {
    const { repo } = makeMaliciousRepo();
    execFileSync("git", ["config", "core.worktree", tempDir("laa-outside-")], { cwd: repo, windowsHide: true });
    await expect(run(["git", "status"], repo)).rejects.toThrow(/core\.worktree/);
  });
});

// =============================================================================
// ② 업데이트 패키지 서명
// =============================================================================

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

const node = (script: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { ...process.env, ...env } });

/** 키 쌍 만들기 (gen-signing-key.mjs 실행) */
function makeKeys() {
  const dir = tempDir("laa-keys-");
  const privateKey = path.join(dir, "private.pem");
  const publicKey = path.join(dir, "public.pem");
  const result = node(path.resolve("scripts/gen-signing-key.mjs"), ["--private", privateKey, "--public", publicKey]);
  expect(result.status, result.stderr).toBe(0);
  expect(fs.readFileSync(privateKey, "utf8")).toContain("PRIVATE KEY");
  expect(fs.readFileSync(publicKey, "utf8")).toContain("PUBLIC KEY");
  return { privateKey, publicKey, output: result.stdout };
}

/** 최소 패키지 폴더 (phase4.test.ts와 같은 형식) */
function makePackage(version: string, files: Record<string, string>) {
  const dir = tempDir("laa-pkg-");
  fs.mkdirSync(path.join(dir, "scripts"));
  fs.cpSync(path.resolve("scripts/apply-update.mjs"), path.join(dir, "scripts", "apply-update.mjs"));
  const all: Record<string, string> = { "package.json": JSON.stringify({ name: "local-ai-agent", version }), ...files };
  for (const [rel, content] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  const manifestFiles: Record<string, { sha256: string; size: number }> = {};
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const data = fs.readFileSync(full);
        manifestFiles[path.relative(dir, full).replace(/\\/g, "/")] = { sha256: createHash("sha256").update(data).digest("hex"), size: data.length };
      }
    }
  };
  walk(dir);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ name: "local-ai-agent", version, includes: {}, files: manifestFiles }));
  return dir;
}

/** 기존 설치본 (0.3.0). publicKey를 주면 config/update-public-key.pem으로 설치 */
function makeTarget(publicKey?: string) {
  const target = tempDir("laa-target-");
  fs.writeFileSync(path.join(target, "package.json"), JSON.stringify({ name: "local-ai-agent", version: "0.3.0" }));
  fs.mkdirSync(path.join(target, "config"));
  fs.writeFileSync(path.join(target, "config", "agent.config.jsonc"), "{}");
  fs.mkdirSync(path.join(target, "scripts"));
  fs.writeFileSync(path.join(target, "scripts", "server.mjs"), "old server");
  if (publicKey) fs.copyFileSync(publicKey, path.join(target, "config", "update-public-key.pem"));
  return target;
}

const sign = (pkg: string, privateKey: string) => node(path.resolve("scripts/sign-package.mjs"), [pkg, "--key", privateKey]);
const apply = (pkg: string, args: string[], port: number) =>
  node(path.join(pkg, "scripts", "apply-update.mjs"), args, { PORT: String(port) });

describe("업데이트 패키지 서명 (Ed25519)", () => {
  it("키 생성 → 서명 → 설치된 공개키로 검증 후 적용 (서명 파일도 함께 설치)", async () => {
    const port = await freePort();
    const keys = makeKeys();
    expect(keys.output).toMatch(/지문\(SHA-256\): [0-9a-f]{64}/);
    const pkg = makePackage("0.4.0", { "scripts/server.mjs": "new server" });
    const signed = sign(pkg, keys.privateKey);
    expect(signed.status, signed.stderr).toBe(0);
    expect(fs.readFileSync(path.join(pkg, "manifest.sig"), "utf8").trim()).toMatch(/^[A-Za-z0-9+/]+=*$/);

    const target = makeTarget(keys.publicKey);
    const result = apply(pkg, ["--target", target], port);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("서명 검사 통과");
    expect(fs.readFileSync(path.join(target, "scripts", "server.mjs"), "utf8")).toBe("new server");
    expect(fs.readFileSync(path.join(target, "manifest.json"))).toEqual(fs.readFileSync(path.join(pkg, "manifest.json")));
    expect(fs.existsSync(path.join(target, "manifest.sig"))).toBe(true);
    // 설치된 공개키는 업데이트로 바뀌지 않는다
    expect(fs.readFileSync(path.join(target, "config", "update-public-key.pem"), "utf8")).toBe(fs.readFileSync(keys.publicKey, "utf8"));
  });

  it("manifest를 바꾸면(파일과 해시를 함께 바꿔도) 아무것도 복사하기 전에 거부한다", async () => {
    const port = await freePort();
    const keys = makeKeys();
    const pkg = makePackage("0.4.0", { "scripts/server.mjs": "new server" });
    expect(sign(pkg, keys.privateKey).status).toBe(0);
    // 공격: 파일을 바꾸고 manifest의 해시도 맞춰 고친다 (해시 검사만으로는 통과하는 변조)
    const evil = "evil server";
    fs.writeFileSync(path.join(pkg, "scripts", "server.mjs"), evil);
    const manifest = JSON.parse(fs.readFileSync(path.join(pkg, "manifest.json"), "utf8")) as { files: Record<string, { sha256: string; size: number }> };
    manifest.files["scripts/server.mjs"] = { sha256: createHash("sha256").update(evil).digest("hex"), size: Buffer.byteLength(evil) };
    fs.writeFileSync(path.join(pkg, "manifest.json"), JSON.stringify(manifest));

    const target = makeTarget(keys.publicKey);
    const result = apply(pkg, ["--target", target], port);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("서명 검사 실패");
    expect(fs.readFileSync(path.join(target, "scripts", "server.mjs"), "utf8")).toBe("old server");
    expect(fs.existsSync(path.join(target, "backups"))).toBe(false);
    // --verify-only도 --target이 있으면 서명까지 검사한다
    expect(apply(pkg, ["--verify-only", "--target", target], port).status).not.toBe(0);
  });

  it("공개키가 설치되어 있으면 서명 없는 패키지·다른 키로 서명한 패키지를 거부한다", async () => {
    const port = await freePort();
    const keys = makeKeys();
    const other = makeKeys();
    const target = makeTarget(keys.publicKey);

    const unsigned = makePackage("0.4.0", { "scripts/server.mjs": "new server" });
    const missing = apply(unsigned, ["--target", target], port);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("manifest.sig");

    const wrongKey = makePackage("0.4.0", { "scripts/server.mjs": "new server" });
    expect(sign(wrongKey, other.privateKey).status).toBe(0);
    const wrong = apply(wrongKey, ["--target", target], port);
    expect(wrong.status).not.toBe(0);
    expect(wrong.stderr).toContain("서명 검사 실패");

    // 깨진 서명 파일
    fs.writeFileSync(path.join(wrongKey, "manifest.sig"), "not base64 !!");
    expect(apply(wrongKey, ["--target", target], port).status).not.toBe(0);
    expect(fs.readFileSync(path.join(target, "scripts", "server.mjs"), "utf8")).toBe("old server");
  });

  it("공개키가 설치되지 않은 이전 설치본은 경고 후 진행한다(하위 호환)", async () => {
    const port = await freePort();
    const target = makeTarget();
    const pkg = makePackage("0.4.0", { "scripts/server.mjs": "new server" });
    const result = apply(pkg, ["--target", target], port);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("서명을 검사하지 않습니다");
    expect(fs.readFileSync(path.join(target, "scripts", "server.mjs"), "utf8")).toBe("new server");
  });

  it("설치된 스크립트로 --package를 지정해 새 패키지를 검사·적용할 수 있다", async () => {
    const port = await freePort();
    const keys = makeKeys();
    const target = makeTarget(keys.publicKey);
    fs.cpSync(path.resolve("scripts/apply-update.mjs"), path.join(target, "scripts", "apply-update.mjs"));
    const pkg = makePackage("0.4.0", { "scripts/server.mjs": "new server" });
    // 설치된 스크립트가 (패키지 안의 스크립트와 무관하게) 서명을 검사한다: 잘못된 서명 → 거부
    fs.writeFileSync(path.join(pkg, "manifest.sig"), Buffer.alloc(64).toString("base64"));
    const rejected = node(path.join(target, "scripts", "apply-update.mjs"), ["--package", pkg, "--target", target], { PORT: String(port) });
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain("서명 검사 실패");

    expect(sign(pkg, keys.privateKey).status).toBe(0);
    const accepted = node(path.join(target, "scripts", "apply-update.mjs"), ["--package", pkg, "--target", target], { PORT: String(port) });
    expect(accepted.status, accepted.stderr + accepted.stdout).toBe(0);
    expect(fs.readFileSync(path.join(target, "scripts", "server.mjs"), "utf8")).toBe("new server");
  });

  it("키 파일이 이미 있으면 --force 없이 덮어쓰지 않는다", () => {
    const keys = makeKeys();
    const before = fs.readFileSync(keys.privateKey, "utf8");
    const again = node(path.resolve("scripts/gen-signing-key.mjs"), ["--private", keys.privateKey, "--public", keys.publicKey]);
    expect(again.status).not.toBe(0);
    expect(fs.readFileSync(keys.privateKey, "utf8")).toBe(before);
  });
});

// =============================================================================
// ③ 벡터 검색 행렬화·top-k
// =============================================================================

/** 재현 가능한 의사 난수 (mulberry32) */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomMatrix(rows: number, dim: number, next: () => number, idBase: number) {
  const data = new Float32Array(rows * dim);
  for (let r = 0; r < rows; r += 1) {
    let norm = 0;
    for (let i = 0; i < dim; i += 1) {
      const v = next() * 2 - 1;
      data[r * dim + i] = v;
      norm += v * v;
    }
    norm = Math.sqrt(norm);
    for (let i = 0; i < dim; i += 1) data[r * dim + i]! /= norm;
  }
  return { dim, ids: Array.from({ length: rows }, (_, r) => idBase + r), data };
}

/** 기존 방식(전체 점수 정렬)과 같은 기준의 단순 구현 */
function naiveTopK(matrices: { dim: number; ids: number[]; data: Float32Array }[], query: Float32Array, k: number): number[] {
  const scored: { id: number; score: number }[] = [];
  for (const m of matrices) {
    if (m.dim !== query.length) continue;
    m.ids.forEach((id, r) => {
      let dot = 0;
      for (let i = 0; i < m.dim; i += 1) dot += m.data[r * m.dim + i]! * query[i]!;
      scored.push({ id, score: dot });
    });
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map((s) => s.id);
}

describe("벡터 검색 행렬화·top-k", () => {
  it("5,000 × 256 무작위 데이터에서 단순 정렬 구현과 상위 k 순서가 같다", () => {
    const next = random(42);
    const dim = 256;
    const matrices = [randomMatrix(3_000, dim, next, 1), randomMatrix(2_000, dim, next, 100_000)];
    // 차원이 다른 행렬(손상 데이터)은 건너뛰어야 한다
    const broken = randomMatrix(10, 128, next, 900_000);
    const query = randomMatrix(1, dim, next, 0).data;

    for (const k of [1, 10, 50, 500]) {
      const started = performance.now();
      const fast = topKByDot([...matrices, broken], query, k);
      const fastMs = performance.now() - started;
      const slowStarted = performance.now();
      const naive = naiveTopK(matrices, query, k);
      const naiveMs = performance.now() - slowStarted;
      expect(fast).toEqual(naive);
      if (k === 50) console.log(`[bench] 5000×256 top-${k}: 힙 ${fastMs.toFixed(1)}ms / 전체 정렬 ${naiveMs.toFixed(1)}ms`);
    }
  });

  it("k가 행 수보다 크거나 0이면 안전하게 처리하고, 동점은 먼저 나온 행이 앞선다", () => {
    const matrix = { dim: 2, ids: [10, 20, 30], data: new Float32Array([1, 0, 0, 1, 1, 0]) };
    const query = new Float32Array([1, 0]);
    expect(topKByDot([matrix], query, 10)).toEqual([10, 30, 20]);
    expect(topKByDot([matrix], query, 0)).toEqual([]);
    expect(topKByDot([{ dim: 0, ids: [], data: new Float32Array(0) }], query, 5)).toEqual([]);
  });

  it("loadEmbeddingMatrix: 현재 모델 벡터만 연속 행렬로 읽고, 차원이 다른 행은 건너뛴다", () => {
    const db = new AppDatabase(path.join(tempDir(), "app.db"));
    const repo = new DocumentRepository(db);
    repo.createCollection({ id: "c1", name: "c1", description: "", ownerId: null });
    repo.createDocument({ id: "d1", collectionId: "c1", fileName: "a.txt", extension: ".txt", sizeBytes: 1, sha256: "x", storedPath: "d1/a.txt" });
    repo.createDocument({ id: "d2", collectionId: "c1", fileName: "b.txt", extension: ".txt", sizeBytes: 1, sha256: "y", storedPath: "d2/b.txt" });
    const chunk = { chunkIndex: 0, pageFrom: 1, pageTo: 1, heading: "", text: "본문", ocr: false, ocrConfidence: null };
    repo.replaceChunks(
      "d1",
      "c1",
      [
        { ...chunk, embedding: new Float32Array([1, 0, 0]) },
        { ...chunk, chunkIndex: 1, embedding: new Float32Array([0, 1, 0]) },
        { ...chunk, chunkIndex: 2, embedding: new Float32Array([0, 0, 1]) },
        { ...chunk, chunkIndex: 3, embedding: null },
      ],
      "model-a",
    );
    repo.replaceChunks("d2", "c1", [{ ...chunk, embedding: new Float32Array([0.5, 0.5, 0]) }], "model-b");
    // 손상: 같은 모델인데 차원이 다른 행
    const brokenId = (db.db.prepare("SELECT id FROM chunks WHERE document_id = 'd1' AND chunk_index = 2").get() as { id: number }).id;
    db.db.prepare("UPDATE chunks SET embedding = ? WHERE id = ?").run(new Uint8Array(new Float32Array([1, 2]).buffer), brokenId);

    const matrix = repo.loadEmbeddingMatrix("c1", "model-a");
    expect(matrix.dim).toBe(3);
    expect(matrix.ids).toHaveLength(2);
    expect(matrix.skipped).toBe(1);
    expect([...matrix.data]).toEqual([1, 0, 0, 0, 1, 0]);
    expect(topKByDot([matrix], new Float32Array([0, 1, 0]), 1)).toEqual([matrix.ids[1]]);

    const other = repo.loadEmbeddingMatrix("c1", "model-b");
    expect(other.ids).toHaveLength(1);
    expect(repo.loadEmbeddingMatrix("c1", "none")).toMatchObject({ dim: 0, ids: [] });
    db.close();
  });
});
