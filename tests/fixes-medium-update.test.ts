/**
 * 오프라인 업데이트(scripts/apply-update.mjs) 코드 리뷰 중간 등급 수정 회귀 테스트
 *  - B-3: 교체 중 실패하면 반쯤 바뀐 설치본이 남지 않고 백업으로 자동 복원된다.
 *  - B-4: --with-bin 업데이트를 되돌리면 bin도 복원되고, 업데이트 때 새로 생긴 항목은 지워진다.
 *
 * 실패는 `node --import <preload>`로 fs 함수를 바꿔 끼워 흉내 낸다(운영 코드에 테스트용 분기를 두지 않음).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { tempDir } from "./helpers";

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

/** 최소 패키지 폴더 (manifest 포함) */
function makePackage(version: string, files: Record<string, string>, includes: Record<string, boolean> = {}) {
  const dir = tempDir("laa-pkg-");
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.copyFileSync(path.resolve("scripts/apply-update.mjs"), path.join(dir, "scripts", "apply-update.mjs"));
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
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ name: "local-ai-agent", version, includes, files: manifestFiles }));
  return dir;
}

/** 기존 설치본 (0.3.0) */
function makeInstall(extra: Record<string, string> = {}) {
  const target = tempDir("laa-target-");
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "local-ai-agent", version: "0.3.0" }),
    "manifest.json": "old-manifest",
    "scripts/old.mjs": "old",
    "config/agent.config.jsonc": '{ "mode": "multi" }',
    "data/app.db": "old-db",
    ...extra,
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(target, rel)), { recursive: true });
    fs.writeFileSync(path.join(target, rel), content);
  }
  return target;
}

/** 설치 폴더 상태 스냅숏 (backups/ 제외, 상대 경로 → 내용) */
function snapshot(root: string) {
  const result: Record<string, string> = {};
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(root, full).replace(/\\/g, "/");
      if (rel === "backups") continue;
      if (entry.isDirectory()) walk(full);
      else result[rel] = fs.readFileSync(full, "utf8");
    }
  };
  walk(root);
  return result;
}

/** fs 함수를 바꿔 실패를 흉내 내는 preload 모듈 */
const PRELOAD = `
import fs from "node:fs";
import path from "node:path";
const failEntry = process.env.TEST_FAIL_SWAP_ENTRY;
const failStageFile = process.env.TEST_FAIL_STAGE_FILE;
const renameAlwaysEperm = process.env.TEST_RENAME_EPERM === "1";
const { renameSync, cpSync, writeFileSync } = fs;
const eperm = (p) => Object.assign(new Error("EPERM: operation not permitted, " + p), { code: "EPERM" });
const fromStaging = (p) => String(p).includes(".update-staging-");
fs.renameSync = (from, to) => {
  if (renameAlwaysEperm) throw eperm(from);
  if (failEntry && fromStaging(from) && !fromStaging(to) && path.basename(String(to)) === failEntry) throw eperm(to);
  return renameSync(from, to);
};
fs.cpSync = (from, to, options) => {
  if (failEntry && fromStaging(from) && !fromStaging(to) && path.basename(String(to)) === failEntry) throw eperm(to);
  return cpSync(from, to, options);
};
fs.writeFileSync = (file, ...rest) => {
  if (failStageFile && fromStaging(file) && String(file).endsWith(failStageFile)) {
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  }
  return writeFileSync(file, ...rest);
};
`;

function run(pkgDir: string, args: string[], port: number, env: Record<string, string> = {}) {
  const preloadDir = tempDir("laa-preload-");
  const preload = path.join(preloadDir, "fail-preload.mjs");
  fs.writeFileSync(preload, PRELOAD);
  return spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, path.join(pkgDir, "scripts", "apply-update.mjs"), ...args], {
    encoding: "utf8",
    env: { ...process.env, PORT: String(port), ...env },
  });
}

const PACKAGE_FILES = {
  "scripts/server.mjs": "new server",
  "config.default/agent.config.jsonc": '{ "mode": "single" }',
  "start.bat": "@echo off",
  "reset-admin.bat": "@echo off",
  "node/node.exe": "fake node",
};

describe("B-3: 교체 중 실패 → 자동 되돌리기", () => {
  it("교체 도중 파일 잠금으로 실패하면 설치 폴더가 업데이트 전 상태로 돌아가고 오류로 끝난다", async () => {
    const port = await freePort();
    const target = makeInstall();
    const before = snapshot(target);
    const pkg = makePackage("0.4.0", PACKAGE_FILES);

    // scripts·package.json·start.bat·reset-admin.bat·config.default를 바꾼 뒤 manifest.json에서 실패
    const result = run(pkg, ["--target", target], port, { TEST_FAIL_SWAP_ENTRY: "manifest.json" });
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain("이전 상태(0.3.0)로 되돌렸습니다");

    expect(snapshot(target)).toEqual(before);
    expect(fs.readdirSync(target).some((name) => name.startsWith(".update-staging-"))).toBe(false);
  });

  it("새 파일 준비 중 실패(디스크 부족)하면 설치 폴더를 건드리지 않는다", async () => {
    const port = await freePort();
    const target = makeInstall();
    const before = snapshot(target);
    const pkg = makePackage("0.4.0", PACKAGE_FILES);

    const result = run(pkg, ["--target", target], port, { TEST_FAIL_STAGE_FILE: "server.mjs" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("설치 폴더는 바뀌지 않았습니다");
    expect(snapshot(target)).toEqual(before);
  });

  it("이름 바꾸기가 EPERM으로 막혀도 복사 방식으로 대신해 업데이트를 끝낸다", async () => {
    const port = await freePort();
    const target = makeInstall();
    const pkg = makePackage("0.4.0", PACKAGE_FILES);

    const result = run(pkg, ["--target", target], port, { TEST_RENAME_EPERM: "1" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(target, "scripts", "server.mjs"), "utf8")).toBe("new server");
    expect(fs.existsSync(path.join(target, "scripts", "old.mjs"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8")).version).toBe("0.4.0");
    expect(fs.readFileSync(path.join(target, "config", "agent.config.jsonc"), "utf8")).toContain("multi");
  });
});

describe("B-4: bin 백업과 새로 생긴 항목 정리", () => {
  it("--with-bin 업데이트 후 되돌리면 bin이 복원되고 새로 생긴 항목은 지워진다", async () => {
    const port = await freePort();
    const target = makeInstall({ "bin/llama.cpp/llama-server.exe": "old llama", "bin/user-tool.exe": "user" });
    const before = snapshot(target);
    const pkg = makePackage("0.4.0", { ...PACKAGE_FILES, "bin/llama.cpp/llama-server.exe": "new llama", "bin/llama.cpp/new.dll": "dll" }, { bin: true });

    const result = run(pkg, ["--target", target], port);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(target, "bin", "llama.cpp", "llama-server.exe"), "utf8")).toBe("new llama");
    // 사용자가 따로 넣은 bin 파일은 업데이트 때도 유지
    expect(fs.readFileSync(path.join(target, "bin", "user-tool.exe"), "utf8")).toBe("user");
    expect(fs.existsSync(path.join(target, "node", "node.exe"))).toBe(true);

    const backupRoot = path.join(target, "backups");
    const [backup] = fs.readdirSync(backupRoot);
    const info = JSON.parse(fs.readFileSync(path.join(backupRoot, backup!, "backup-info.json"), "utf8"));
    expect(info.createdEntries).toEqual(expect.arrayContaining(["start.bat", "reset-admin.bat", "config.default", "node"]));
    expect(info.createdEntries).not.toContain("bin");
    expect(fs.existsSync(path.join(backupRoot, backup!, "program", "bin", "llama.cpp", "llama-server.exe"))).toBe(true);

    fs.writeFileSync(path.join(target, "data", "app.db"), "migrated-db");
    const rollback = run(pkg, ["--target", target, "--rollback", path.join(backupRoot, backup!)], port);
    expect(rollback.status, rollback.stdout + rollback.stderr).toBe(0);
    expect(snapshot(target)).toEqual(before);
  });

  it("bin이 없던 설치본에 bin을 넣은 업데이트를 되돌리면 bin이 지워진다", async () => {
    const port = await freePort();
    const target = makeInstall();
    const pkg = makePackage("0.4.0", { "bin/llama.cpp/llama-server.exe": "new llama" }, { bin: true });

    expect(run(pkg, ["--target", target], port).status).toBe(0);
    const backupRoot = path.join(target, "backups");
    const [backup] = fs.readdirSync(backupRoot);
    const rollback = run(pkg, ["--target", target, "--rollback", path.join(backupRoot, backup!)], port);
    expect(rollback.status, rollback.stdout + rollback.stderr).toBe(0);
    expect(fs.existsSync(path.join(target, "bin"))).toBe(false);
  });

  it("createdEntries가 없는 이전 형식 백업도 되돌릴 수 있다(새 항목은 남김)", async () => {
    const port = await freePort();
    const target = makeInstall();
    const pkg = makePackage("0.4.0", PACKAGE_FILES);
    expect(run(pkg, ["--target", target], port).status).toBe(0);

    const backupRoot = path.join(target, "backups");
    const [backup] = fs.readdirSync(backupRoot);
    const infoPath = path.join(backupRoot, backup!, "backup-info.json");
    const { createdEntries: _dropped, includesBin: _bin, ...legacy } = JSON.parse(fs.readFileSync(infoPath, "utf8"));
    fs.writeFileSync(infoPath, JSON.stringify(legacy));

    const rollback = run(pkg, ["--target", target, "--rollback", path.join(backupRoot, backup!)], port);
    expect(rollback.status, rollback.stdout + rollback.stderr).toBe(0);
    expect(rollback.stdout).toContain("이전 형식의 백업");
    expect(JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8")).version).toBe("0.3.0");
    expect(fs.existsSync(path.join(target, "scripts", "old.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(target, "node", "node.exe"))).toBe(true);
  });

  it("backup-info.json의 createdEntries에 알 수 없는 경로가 있어도 지우지 않는다", async () => {
    const port = await freePort();
    const target = makeInstall();
    const pkg = makePackage("0.4.0", PACKAGE_FILES);
    expect(run(pkg, ["--target", target], port).status).toBe(0);

    const backupRoot = path.join(target, "backups");
    const [backup] = fs.readdirSync(backupRoot);
    const infoPath = path.join(backupRoot, backup!, "backup-info.json");
    const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
    fs.writeFileSync(infoPath, JSON.stringify({ ...info, createdEntries: [...info.createdEntries, "config", "data", "../outside"] }));

    const rollback = run(pkg, ["--target", target, "--rollback", path.join(backupRoot, backup!)], port);
    expect(rollback.status, rollback.stdout + rollback.stderr).toBe(0);
    expect(fs.readFileSync(path.join(target, "config", "agent.config.jsonc"), "utf8")).toContain("multi");
    expect(fs.existsSync(path.join(target, "data", "app.db"))).toBe(true);
  });
});
