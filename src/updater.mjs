// Plugin code auto-updater for agent-router.
//
// Supports both install layouts cleanly with zero dependencies:
//   - git checkout / npm link: safe fast-forward pull (`git merge --ff-only`)
//     ONLY when the working tree is clean and local HEAD has 0 ahead commits.
//   - global npm install: checks GitHub package.json semver and runs
//     `npm install -g git+https://github.com/MisterRaindrop/agent-router-cc.git`.
//
// Background checks are throttled (default every 6h) and spawned detached so
// hooks and statusLine never block on git or network I/O.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { syncCatalog } from "./catalog.mjs";
import {
  REMOTE_PACKAGE_JSON_URL,
  REPO_ROOT,
  REPOSITORY_GIT_URL,
  readPackageVersion,
} from "./version.mjs";

const execFileAsync = promisify(execFile);

export const DEFAULT_UPDATE_INTERVAL_HOURS = 6;
const IN_PROGRESS_TTL_MS = 5 * 60 * 1000;
const GIT_TIMEOUT_MS = 15_000;
const NPM_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 8_000;

export function getUpdateStatePath(env = process.env) {
  const home =
    env?.AGENT_ROUTER_HOME && String(env.AGENT_ROUTER_HOME).trim()
      ? path.resolve(String(env.AGENT_ROUTER_HOME).trim())
      : path.join(
          (env?.HOME && String(env.HOME).trim()) || process.env.HOME || ".",
          ".agent-router"
        );
  return path.join(home, "runtime", "update-state.json");
}

function atomicWriteJsonFile(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = Math.random().toString(36).slice(2, 10);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function readUpdateState({ env = process.env } = {}) {
  try {
    const raw = fs.readFileSync(getUpdateStatePath(env), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeUpdateState(data, { env = process.env } = {}) {
  try {
    atomicWriteJsonFile(getUpdateStatePath(env), data);
  } catch {
    // non-fatal runtime cache error
  }
  return data;
}

export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || "")
      .trim()
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function detectInstallMode(repoRoot = REPO_ROOT) {
  try {
    return fs.existsSync(path.join(repoRoot, ".git")) ? "git" : "npm";
  } catch {
    return "npm";
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

export function shouldCheckForUpdate(state, { env = process.env, now = Date.now() } = {}) {
  if (env?.AGENT_ROUTER_NO_AUTO_UPDATE === "1" || env?.AGENT_ROUTER_NO_AUTO_UPDATE === "true") {
    return false;
  }
  if (state?.autoUpdate?.enabled === false) {
    return false;
  }
  const intervalHours =
    typeof state?.autoUpdate?.intervalHours === "number" &&
    Number.isFinite(state.autoUpdate.intervalHours) &&
    state.autoUpdate.intervalHours > 0
      ? state.autoUpdate.intervalHours
      : DEFAULT_UPDATE_INTERVAL_HOURS;
  const intervalMs = intervalHours * 3600 * 1000;

  const prev = readUpdateState({ env });
  if (
    prev.inProgressPid &&
    prev.inProgressStartedAt &&
    now - Date.parse(prev.inProgressStartedAt) < IN_PROGRESS_TTL_MS &&
    isPidAlive(prev.inProgressPid)
  ) {
    return false;
  }
  const lastCheckedMs = prev.lastCheckedAt ? Date.parse(prev.lastCheckedAt) : 0;
  if (Number.isFinite(lastCheckedMs) && lastCheckedMs > 0 && now - lastCheckedMs < intervalMs) {
    return false;
  }
  return true;
}

async function runCmd(file, args, { cwd, env, timeoutMs, execImpl } = {}) {
  const fn = execImpl || execFileAsync;
  const res = await fn(file, args, {
    cwd,
    env: {
      ...env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
    },
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
  });
  return {
    stdout: String(res?.stdout ?? ""),
    stderr: String(res?.stderr ?? ""),
  };
}

async function resolveGitTarget(repoRoot, env, execImpl) {
  const { stdout: branchOut } = await runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd: repoRoot,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
    execImpl,
  });
  const branch = branchOut.trim();
  if (!branch || branch === "HEAD") {
    return { branch: branch || "HEAD", upstream: null, remote: null, remoteBranch: null };
  }

  // Prefer the branch's configured upstream tracking ref; fall back to
  // origin/main when on `main`.
  let upstream = null;
  try {
    const { stdout: upOut } = await runCmd(
      "git",
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
      { cwd: repoRoot, env, timeoutMs: GIT_TIMEOUT_MS, execImpl }
    );
    upstream = upOut.trim() || null;
  } catch {
    if (branch === "main") {
      try {
        await runCmd("git", ["remote", "get-url", "origin"], {
          cwd: repoRoot,
          env,
          timeoutMs: GIT_TIMEOUT_MS,
          execImpl,
        });
        upstream = "origin/main";
      } catch {
        upstream = null;
      }
    }
  }

  if (!upstream || !upstream.includes("/")) {
    return { branch, upstream: null, remote: null, remoteBranch: null };
  }
  const slash = upstream.indexOf("/");
  return {
    branch,
    upstream,
    remote: upstream.slice(0, slash),
    remoteBranch: upstream.slice(slash + 1),
  };
}

async function updateViaGit({ checkOnly, repoRoot, env, execImpl }) {
  const fromVersion = readPackageVersion(repoRoot);
  const { stdout: headOut } = await runCmd("git", ["rev-parse", "--short", "HEAD"], {
    cwd: repoRoot,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
    execImpl,
  });
  const fromCommit = headOut.trim();

  const { stdout: statusOut } = await runCmd("git", ["status", "--porcelain"], {
    cwd: repoRoot,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
    execImpl,
  });
  const dirtyFiles = statusOut
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (dirtyFiles.length > 0 && !checkOnly) {
    return {
      mode: "git",
      status: "skipped_dirty",
      fromVersion,
      toVersion: fromVersion,
      fromCommit,
      toCommit: fromCommit,
      dirtyCount: dirtyFiles.length,
      message: `工作区有 ${dirtyFiles.length} 处未提交改动，已跳过自动更新以保护本地修改。`,
    };
  }

  const target = await resolveGitTarget(repoRoot, env, execImpl);
  if (!target.upstream) {
    return {
      mode: "git",
      status: "skipped_no_upstream",
      branch: target.branch,
      fromVersion,
      toVersion: fromVersion,
      fromCommit,
      toCommit: fromCommit,
      message: `当前分支 (${target.branch}) 没有配置上游跟踪分支，已跳过更新。`,
    };
  }

  await runCmd("git", ["fetch", "--quiet", target.remote, target.remoteBranch], {
    cwd: repoRoot,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
    execImpl,
  });

  const { stdout: countOut } = await runCmd(
    "git",
    ["rev-list", "--left-right", "--count", `HEAD...${target.upstream}`],
    { cwd: repoRoot, env, timeoutMs: GIT_TIMEOUT_MS, execImpl }
  );
  const [aheadStr, behindStr] = countOut.trim().split(/\s+/);
  const ahead = Number.parseInt(aheadStr, 10) || 0;
  const behind = Number.parseInt(behindStr, 10) || 0;

  if (behind === 0) {
    return {
      mode: "git",
      status: "up_to_date",
      branch: target.branch,
      upstream: target.upstream,
      fromVersion,
      toVersion: fromVersion,
      fromCommit,
      toCommit: fromCommit,
      ahead,
      behind,
      message: `已是最新版本 v${fromVersion} (${fromCommit})。`,
    };
  }

  if (ahead > 0) {
    return {
      mode: "git",
      status: "skipped_diverged",
      branch: target.branch,
      upstream: target.upstream,
      fromVersion,
      toVersion: fromVersion,
      fromCommit,
      toCommit: fromCommit,
      ahead,
      behind,
      message: `本地分支领先 ${ahead} 个提交且落后 ${target.upstream} ${behind} 个提交，已跳过 fast-forward 更新。`,
    };
  }

  let remoteVersion = fromVersion;
  try {
    const { stdout: pkgText } = await runCmd("git", ["show", `${target.upstream}:package.json`], {
      cwd: repoRoot,
      env,
      timeoutMs: GIT_TIMEOUT_MS,
      execImpl,
    });
    const parsedPkg = JSON.parse(pkgText);
    if (typeof parsedPkg?.version === "string" && parsedPkg.version.trim()) {
      remoteVersion = parsedPkg.version.trim();
    }
  } catch {
    // ignore
  }

  if (checkOnly) {
    const dirtySuffix = dirtyFiles.length > 0 ? `（注意：本地工作区有 ${dirtyFiles.length} 处未提交改动）` : "";
    return {
      mode: "git",
      status: "update_available",
      branch: target.branch,
      upstream: target.upstream,
      fromVersion,
      toVersion: remoteVersion,
      fromCommit,
      behind,
      dirtyCount: dirtyFiles.length,
      message: `发现新版本 v${remoteVersion}（落后 ${target.upstream} ${behind} 个提交）${dirtySuffix}，运行 \`agent-router update\` 应用。`,
    };
  }

  await runCmd("git", ["merge", "--ff-only", target.upstream], {
    cwd: repoRoot,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
    execImpl,
  });

  const { stdout: newHeadOut } = await runCmd("git", ["rev-parse", "--short", "HEAD"], {
    cwd: repoRoot,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
    execImpl,
  });
  const toCommit = newHeadOut.trim();
  const toVersion = readPackageVersion(repoRoot);

  let commits = [];
  try {
    const { stdout: logOut } = await runCmd("git", ["log", "--oneline", `${fromCommit}..${toCommit}`], {
      cwd: repoRoot,
      env,
      timeoutMs: GIT_TIMEOUT_MS,
      execImpl,
    });
    commits = logOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 10);
  } catch {
    // ignore
  }

  return {
    mode: "git",
    status: "updated",
    branch: target.branch,
    upstream: target.upstream,
    fromVersion,
    toVersion,
    fromCommit,
    toCommit,
    behind,
    commits,
    message: `已更新插件代码：v${fromVersion} (${fromCommit}) → v${toVersion} (${toCommit})，合入 ${behind} 个提交。`,
  };
}

async function updateViaNpm({ checkOnly, repoRoot, env, execImpl, fetchImpl = globalThis.fetch, sourceUrl }) {
  const fromVersion = readPackageVersion(repoRoot);
  if (typeof fetchImpl !== "function") {
    return {
      mode: "npm",
      status: "error",
      fromVersion,
      toVersion: fromVersion,
      message: "当前 Node 运行时不支持 fetch，无法检查远程版本。",
    };
  }

  const res = await fetchImpl(REMOTE_PACKAGE_JSON_URL, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} while checking ${REMOTE_PACKAGE_JSON_URL}`);
  }
  const pkg = await res.json();
  const latestVersion = typeof pkg?.version === "string" ? pkg.version.trim() : fromVersion;

  if (compareSemver(latestVersion, fromVersion) <= 0) {
    return {
      mode: "npm",
      status: "up_to_date",
      fromVersion,
      toVersion: fromVersion,
      latestVersion,
      message: `已是最新版本 v${fromVersion}。`,
    };
  }

  if (checkOnly) {
    return {
      mode: "npm",
      status: "update_available",
      fromVersion,
      toVersion: latestVersion,
      latestVersion,
      message: `发现新版本 v${fromVersion} → v${latestVersion}，运行 \`agent-router update\` 升级。`,
    };
  }

  const pkgSpec = sourceUrl || REPOSITORY_GIT_URL;
  await runCmd("npm", ["install", "-g", pkgSpec], {
    cwd: repoRoot,
    env,
    timeoutMs: NPM_TIMEOUT_MS,
    execImpl,
  });

  return {
    mode: "npm",
    status: "updated",
    fromVersion,
    toVersion: latestVersion,
    latestVersion,
    message: `已更新插件代码：v${fromVersion} → v${latestVersion}。`,
  };
}

export async function checkAndApplyUpdate({
  checkOnly = false,
  background = false,
  env = process.env,
  repoRoot = REPO_ROOT,
  execImpl,
  fetchImpl,
  sourceUrl,
  refreshCatalog = true,
  spawnImpl,
} = {}) {
  const nowIso = new Date().toISOString();
  const mode = detectInstallMode(repoRoot);
  const prev = readUpdateState({ env });

  let result;
  try {
    result =
      mode === "git"
        ? await updateViaGit({ checkOnly, repoRoot, env, execImpl })
        : await updateViaNpm({ checkOnly, repoRoot, env, execImpl, fetchImpl, sourceUrl });
  } catch (err) {
    const version = readPackageVersion(repoRoot);
    result = {
      mode,
      status: "error",
      fromVersion: version,
      toVersion: version,
      error: err?.message || String(err),
      message: `检查/更新失败：${err?.message || String(err)}`,
    };
  }

  if (refreshCatalog && !checkOnly && (result.status === "updated" || !background)) {
    try {
      await syncCatalog({
        env,
        probeCodex: !background,
        spawnImpl,
      });
    } catch {
      // catalog refresh is best-effort
    }
  }

  const nextState = {
    ...prev,
    lastCheckedAt: nowIso,
    ...(result.status === "updated" ? { lastUpdatedAt: nowIso } : {}),
    status: result.status,
    mode: result.mode,
    currentVersion: result.toVersion || result.fromVersion || readPackageVersion(repoRoot),
    latestVersion: result.toVersion || result.latestVersion || result.fromVersion,
    fromVersion: result.fromVersion || null,
    toVersion: result.toVersion || null,
    fromCommit: result.fromCommit || null,
    toCommit: result.toCommit || null,
    branch: result.branch || null,
    upstream: result.upstream || null,
    message: result.message || "",
    error: result.error || null,
    inProgressPid: null,
    inProgressStartedAt: null,
  };
  writeUpdateState(nextState, { env });
  return result;
}

const DEFAULT_BIN_PATH = fileURLToPath(new URL("../bin/agent-router.mjs", import.meta.url));

export function maybeSpawnBackgroundUpdate(
  state,
  { env = process.env, binPath = DEFAULT_BIN_PATH, spawnImpl = spawn, now = Date.now() } = {}
) {
  if (!shouldCheckForUpdate(state, { env, now })) {
    return false;
  }

  const prev = readUpdateState({ env });
  const stampIso = new Date(now).toISOString();
  try {
    const child = spawnImpl(process.execPath, [binPath, "update", "--background"], {
      detached: true,
      stdio: "ignore",
      env: {
        ...env,
        AGENT_ROUTER_NO_AUTO_UPDATE: "1",
      },
    });
    writeUpdateState(
      {
        ...prev,
        lastCheckedAt: stampIso,
        inProgressPid: child?.pid || process.pid,
        inProgressStartedAt: stampIso,
      },
      { env }
    );
    if (typeof child?.unref === "function") child.unref();
    return true;
  } catch {
    return false;
  }
}
