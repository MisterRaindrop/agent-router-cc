import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkAndApplyUpdate,
  compareSemver,
  detectInstallMode,
  maybeSpawnBackgroundUpdate,
  readUpdateState,
  shouldCheckForUpdate,
  writeUpdateState,
} from "../src/updater.mjs";

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeGitFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-update-"));
  const remoteDir = path.join(root, "remote.git");
  const upstreamDir = path.join(root, "upstream");
  const cloneDir = path.join(root, "clone");
  const routerHome = path.join(root, "router");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(homeDir, { recursive: true });

  git(root, "init", "--bare", remoteDir);
  git(root, "clone", remoteDir, upstreamDir);
  git(upstreamDir, "checkout", "-B", "main");
  fs.writeFileSync(path.join(upstreamDir, "package.json"), JSON.stringify({ name: "agent-router-cc", version: "2.0.0" }, null, 2));
  fs.writeFileSync(path.join(upstreamDir, "hello.txt"), "v1\n");
  git(upstreamDir, "add", ".");
  git(upstreamDir, "commit", "-m", "initial v2.0.0");
  git(upstreamDir, "push", "-u", "origin", "main");
  git(remoteDir, "symbolic-ref", "HEAD", "refs/heads/main");

  git(root, "clone", remoteDir, cloneDir);
  const env = { ...process.env, HOME: homeDir, AGENT_ROUTER_HOME: routerHome };
  return { root, remoteDir, upstreamDir, cloneDir, env };
}

test("compareSemver and detectInstallMode behave accurately", () => {
  assert.equal(compareSemver("2.1.0", "2.0.0"), 1);
  assert.equal(compareSemver("2.1.0", "2.1.0"), 0);
  assert.equal(compareSemver("2.0.9", "2.1.0"), -1);
  assert.equal(compareSemver("v2.10.0", "v2.2.0"), 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-mode-"));
  try {
    assert.equal(detectInstallMode(dir), "npm");
    fs.mkdirSync(path.join(dir, ".git"));
    assert.equal(detectInstallMode(dir), "git");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("git auto-update detects remote commits, fast-forwards cleanly, and skips dirty/diverged repos", async () => {
  const { root, upstreamDir, cloneDir, env } = makeGitFixture();
  try {
    // 1. Already up to date
    const upToDate = await checkAndApplyUpdate({
      repoRoot: cloneDir,
      env,
      refreshCatalog: false,
    });
    assert.equal(upToDate.status, "up_to_date");
    assert.equal(upToDate.fromVersion, "2.0.0");

    // 2. Push a new version upstream
    fs.writeFileSync(path.join(upstreamDir, "package.json"), JSON.stringify({ name: "agent-router-cc", version: "2.1.0" }, null, 2));
    fs.writeFileSync(path.join(upstreamDir, "hello.txt"), "v2\n");
    git(upstreamDir, "add", ".");
    git(upstreamDir, "commit", "-m", "release v2.1.0");
    git(upstreamDir, "push", "origin", "main");

    // --check reports available without changing clone
    const check = await checkAndApplyUpdate({
      checkOnly: true,
      repoRoot: cloneDir,
      env,
      refreshCatalog: false,
    });
    assert.equal(check.status, "update_available");
    assert.equal(check.fromVersion, "2.0.0");
    assert.equal(check.toVersion, "2.1.0");
    assert.equal(check.behind, 1);
    assert.equal(fs.readFileSync(path.join(cloneDir, "hello.txt"), "utf8"), "v1\n");

    // Dirty working tree must NOT be touched
    fs.writeFileSync(path.join(cloneDir, "untracked.tmp"), "local work\n");
    const dirty = await checkAndApplyUpdate({
      repoRoot: cloneDir,
      env,
      refreshCatalog: false,
    });
    assert.equal(dirty.status, "skipped_dirty");
    assert.equal(fs.readFileSync(path.join(cloneDir, "hello.txt"), "utf8"), "v1\n");
    fs.unlinkSync(path.join(cloneDir, "untracked.tmp"));

    // Clean tree fast-forwards to v2.1.0
    const applied = await checkAndApplyUpdate({
      repoRoot: cloneDir,
      env,
      refreshCatalog: false,
    });
    assert.equal(applied.status, "updated");
    assert.equal(applied.fromVersion, "2.0.0");
    assert.equal(applied.toVersion, "2.1.0");
    assert.equal(fs.readFileSync(path.join(cloneDir, "hello.txt"), "utf8"), "v2\n");
    assert.equal(readUpdateState({ env }).status, "updated");
    assert.equal(readUpdateState({ env }).toVersion, "2.1.0");

    // Diverged local commit must NEVER be reset
    fs.writeFileSync(path.join(cloneDir, "local.txt"), "local commit\n");
    git(cloneDir, "add", ".");
    git(cloneDir, "commit", "-m", "local divergence");

    fs.writeFileSync(path.join(upstreamDir, "package.json"), JSON.stringify({ name: "agent-router-cc", version: "2.2.0" }, null, 2));
    git(upstreamDir, "add", ".");
    git(upstreamDir, "commit", "-m", "release v2.2.0");
    git(upstreamDir, "push", "origin", "main");

    const diverged = await checkAndApplyUpdate({
      repoRoot: cloneDir,
      env,
      refreshCatalog: false,
    });
    assert.equal(diverged.status, "skipped_diverged");
    assert.equal(diverged.ahead, 1);
    assert.equal(diverged.behind, 1);
    assert.equal(fs.existsSync(path.join(cloneDir, "local.txt")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("npm mode checks remote package.json semver and invokes npm install -g when outdated", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-npm-upd-"));
  const routerHome = path.join(dir, "router");
  const pkgDir = path.join(dir, "pkg");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "agent-router-cc", version: "2.0.0" }));
  const env = { ...process.env, HOME: dir, AGENT_ROUTER_HOME: routerHome };

  try {
    const execCalls = [];
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return { version: "2.1.0" };
      },
    });
    const fakeExec = async (file, args) => {
      execCalls.push({ file, args });
      return { stdout: "added 1 package\n", stderr: "" };
    };

    const check = await checkAndApplyUpdate({
      checkOnly: true,
      repoRoot: pkgDir,
      env,
      fetchImpl: fakeFetch,
      execImpl: fakeExec,
      refreshCatalog: false,
    });
    assert.equal(check.status, "update_available");
    assert.equal(check.toVersion, "2.1.0");
    assert.equal(execCalls.length, 0);

    const applied = await checkAndApplyUpdate({
      repoRoot: pkgDir,
      env,
      fetchImpl: fakeFetch,
      execImpl: fakeExec,
      refreshCatalog: false,
    });
    assert.equal(applied.status, "updated");
    assert.equal(execCalls.length, 1);
    assert.equal(execCalls[0].file, "npm");
    assert.deepEqual(execCalls[0].args.slice(0, 2), ["install", "-g"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("background update throttling respects enabled flag, env override, and intervalHours", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-throttle-"));
  const env = { ...process.env, HOME: dir, AGENT_ROUTER_HOME: dir };
  delete env.AGENT_ROUTER_NO_AUTO_UPDATE;
  try {
    const state = { autoUpdate: { enabled: true, intervalHours: 6 } };
    const t0 = Date.parse("2026-12-30T10:00:00Z");

    assert.equal(shouldCheckForUpdate(state, { env, now: t0 }), true);
    assert.equal(shouldCheckForUpdate({ autoUpdate: { enabled: false, intervalHours: 6 } }, { env, now: t0 }), false);
    assert.equal(shouldCheckForUpdate(state, { env: { ...env, AGENT_ROUTER_NO_AUTO_UPDATE: "1" }, now: t0 }), false);

    const spawns = [];
    let unrefCalled = false;
    const fakeSpawn = (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      return { pid: 999999, unref: () => { unrefCalled = true; } };
    };

    assert.equal(maybeSpawnBackgroundUpdate(state, { env, spawnImpl: fakeSpawn, now: t0 }), true);
    assert.equal(spawns.length, 1);
    assert.equal(unrefCalled, true);
    assert.equal(spawns[0].opts.detached, true);
    assert.equal(spawns[0].opts.env.AGENT_ROUTER_NO_AUTO_UPDATE, "1");

    // 1 hour later: still throttled
    assert.equal(shouldCheckForUpdate(state, { env, now: t0 + 3600_000 }), false);
    // 7 hours later: due again
    writeUpdateState({ ...readUpdateState({ env }), inProgressPid: null }, { env });
    assert.equal(shouldCheckForUpdate(state, { env, now: t0 + 7 * 3600_000 }), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
