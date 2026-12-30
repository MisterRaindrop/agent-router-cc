import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  applyRouteChange,
  clearSessionRoute,
  extractHostSessionId,
  getBackupDir,
  getLockPath,
  getSessionId,
  getStatePath,
  loadState,
  resetSessions,
  resolveEffectiveConfig,
  resolveEffectiveMode,
  setMode,
  setProviderConfig,
  setSessionId,
  setSessionRoute,
} from "../src/state.mjs";

const STATE_MODULE = fileURLToPath(new URL("../src/state.mjs", import.meta.url));

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-state-"));
  const env = { ...process.env, HOME: dir, AGENT_ROUTER_HOME: dir, AGENT_ROUTER_NO_AUTO_UPDATE: "1" };
  delete env.CODEX_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  return { dir, env };
}

test("initializes default state with exact v2.1 auto defaults", () => {
  const { dir, env } = makeEnv();
  try {
    const state = loadState({ env });
    assert.equal(state.version, 2);
    assert.equal(state.schemaRevision, 2);
    assert.equal(state.mode, "off");
    assert.equal(state.scope, "global");
    assert.deepEqual(state.codex, {
      model: "auto",
      effort: "xhigh",
      fast: false,
    });
    assert.deepEqual(state.claude, {
      model: "auto",
      effort: "high",
      fast: false,
    });
    assert.deepEqual(state.autoUpdate, { enabled: true, intervalHours: 6 });
    assert.equal(state.catalog.codexModels[0], "auto");
    assert.equal(state.catalog.claudeModels[0], "auto");
    assert.equal(fs.existsSync(getStatePath(env)), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("migrates legacy v2.0.0 hardcoded defaults to auto while preserving custom models and explicit v2.1 pins", () => {
  const { dir, env } = makeEnv();
  try {
    fs.writeFileSync(
      getStatePath(env),
      JSON.stringify({
        version: 2,
        mode: "codex",
        codex: { model: "gpt-6.2-sol", effort: "xhigh", fast: false },
        claude: { model: "claude-opus-5-5", effort: "high", fast: false },
        catalog: {
          codexModels: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "my-custom-codex"],
          claudeModels: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1", "my-custom-claude"],
        },
      })
    );

    const migrated = loadState({ env });
    assert.equal(migrated.codex.model, "auto");
    assert.equal(migrated.claude.model, "auto");
    assert.deepEqual(migrated.customModels.codex, ["my-custom-codex"]);
    assert.deepEqual(migrated.customModels.claude, ["my-custom-claude"]);
    assert.ok(migrated.catalog.codexModels.includes("my-custom-codex"));
    assert.ok(migrated.catalog.claudeModels.includes("my-custom-claude"));

    // Once saved at schemaRevision 2, explicitly pinning gpt-6.2-sol is honored
    const pinned = setProviderConfig("codex", { model: "gpt-6.2-sol" }, { env });
    assert.equal(pinned.codex.model, "gpt-6.2-sol");
    assert.equal(loadState({ env }).codex.model, "gpt-6.2-sol");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("supports global vs workspace mode override and session persistence", () => {
  const { dir, env } = makeEnv();
  const repoA = path.join(dir, "repo-a");
  const repoB = path.join(dir, "repo-b");
  try {
    setMode("codex", { env });
    setMode("claude", { workspace: true, cwd: repoA, env });

    const state = loadState({ env });
    assert.deepEqual(resolveEffectiveMode(state, repoA), {
      mode: "claude",
      scope: "workspace",
      workspaceKey: path.resolve(repoA),
    });
    assert.deepEqual(resolveEffectiveMode(state, repoB), {
      mode: "codex",
      scope: "global",
      workspaceKey: null,
    });

    setSessionId("codex", "thread-123", { cwd: repoA, env });
    setSessionId("claude", "sess-456", { cwd: repoA, env });

    const withSessions = loadState({ env });
    assert.equal(getSessionId(withSessions, "codex", repoA), "thread-123");
    assert.equal(getSessionId(withSessions, "claude", repoA), "sess-456");
    assert.equal(getSessionId(withSessions, "codex", repoB), null);

    resetSessions("codex", { cwd: repoA, env });
    const afterResetOne = loadState({ env });
    assert.equal(getSessionId(afterResetOne, "codex", repoA), null);
    assert.equal(getSessionId(afterResetOne, "claude", repoA), "sess-456");

    resetSessions("all", { cwd: repoA, env });
    const afterResetAll = loadState({ env });
    assert.equal(getSessionId(afterResetAll, "claude", repoA), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("updates provider config, accepts upstream effort tiers, and adds custom models to catalog", () => {
  const { dir, env } = makeEnv();
  try {
    const next = setProviderConfig(
      "codex",
      { model: "gpt-6.3-custom", effort: "persistent", fast: true },
      { env }
    );
    assert.equal(next.codex.model, "gpt-6.3-custom");
    assert.equal(next.codex.effort, "persistent");
    assert.equal(next.codex.fast, true);
    assert.ok(next.catalog.codexModels.includes("gpt-6.3-custom"));

    const claudeNext = setProviderConfig("claude", { effort: "xhigh" }, { env });
    assert.equal(claudeNext.claude.effort, "xhigh");

    assert.throws(() => setProviderConfig("codex", { effort: "bogus" }, { env }));
    assert.throws(() => setProviderConfig("claude", { effort: "bogus" }, { env }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("atomic writes survive concurrent writes without producing malformed JSON", async () => {
  const { dir, env } = makeEnv();
  try {
    const ops = [];
    for (let i = 0; i < 40; i += 1) {
      ops.push(
        Promise.resolve().then(() => {
          setProviderConfig("codex", { fast: i % 2 === 0 }, { env });
          const raw = fs.readFileSync(getStatePath(env), "utf8");
          const parsed = JSON.parse(raw);
          assert.equal(parsed.version, 2);
        })
      );
    }
    await Promise.all(ops);
    const leftoverTmp = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftoverTmp, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("isolates parallel conversations with session > workspace > global precedence", () => {
  const { dir, env } = makeEnv();
  const repo = path.join(dir, "repo");
  try {
    setMode("off", { env });
    setMode("codex", { workspace: true, cwd: repo, env });

    setSessionRoute(
      "conv-a",
      { mode: "codex", codex: { model: "gpt-6.2-sol", effort: "xhigh", fast: true } },
      { env }
    );
    setSessionRoute(
      "conv-b",
      {
        mode: "codex+claude",
        codex: { model: "gpt-6.2-astra", effort: "high", fast: false },
        claude: { model: "claude-opus-5-5", effort: "max", fast: false },
      },
      { env }
    );
    setSessionRoute("conv-c", { mode: "claude" }, { env });

    const state = loadState({ env });
    const a = resolveEffectiveConfig(state, { sessionId: "conv-a", cwd: repo });
    const b = resolveEffectiveConfig(state, { sessionId: "conv-b", cwd: repo });
    const c = resolveEffectiveConfig(state, { sessionId: "conv-c", cwd: repo });
    const d = resolveEffectiveConfig(state, { sessionId: "conv-d", cwd: repo });
    const outside = resolveEffectiveConfig(state, { sessionId: "conv-d", cwd: dir });

    assert.equal(a.mode, "codex");
    assert.equal(a.scope, "session");
    assert.equal(a.codex.fast, true);

    assert.equal(b.mode, "codex+claude");
    assert.equal(b.codex.model, "gpt-6.2-astra");
    assert.equal(b.claude.effort, "max");

    assert.equal(c.mode, "claude");
    assert.equal(c.claude.effort, "high");

    assert.equal(d.mode, "codex");
    assert.equal(d.scope, "workspace");

    assert.equal(outside.mode, "off");
    assert.equal(outside.scope, "global");

    assert.equal(
      extractHostSessionId({
        transcript_path: "/Users/me/.gemini/antigravity-cli/brain/d9d04b86-634f-40fa-bfbe-5a4c6442b4e9/.system_generated/logs/transcript.jsonl",
      }),
      "d9d04b86-634f-40fa-bfbe-5a4c6442b4e9"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a host session never falls back to the directory's delegated thread", () => {
  const { dir, env } = makeEnv();
  const repo = path.join(dir, "repo");
  try {
    setSessionId("codex", "thr-dir", { cwd: repo, env });
    setSessionId("codex", "thr-A", { cwd: repo, hostSessionId: "conv-A", env });
    const st = loadState({ env });
    assert.equal(getSessionId(st, "codex", repo, "conv-A"), "thr-A");
    assert.equal(getSessionId(st, "codex", repo, "conv-B"), null);
    assert.equal(getSessionId(st, "codex", repo), "thr-dir");

    const res = resetSessions("all", { cwd: repo, hostSessionId: "conv-B", env });
    assert.equal(res.scope, "session");
    assert.equal(res.key, "conv-B");
    assert.deepEqual(res.cleared, []);
    assert.equal(getSessionId(res.state, "codex", repo), "thr-dir");

    const resA = resetSessions("codex", { cwd: repo, hostSessionId: "conv-A", env });
    assert.deepEqual(resA.cleared, ["codex"]);
    assert.equal(getSessionId(resA.state, "codex", repo), "thr-dir");

    const resDir = resetSessions("all", { cwd: repo, env });
    assert.equal(resDir.scope, "workspace");
    assert.equal(resDir.key, path.resolve(repo));
    assert.deepEqual(resDir.cleared, ["codex"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a session override stores only changed fields and keeps inheriting global model/effort", () => {
  const { dir, env } = makeEnv();
  try {
    setMode("codex", { env });
    setProviderConfig("codex", { fast: true }, { sessionId: "conv-f", env });
    let st = loadState({ env });
    assert.deepEqual(st.conversations["conv-f"].codex, { fast: true });
    assert.equal(st.conversations["conv-f"].mode, null);

    setProviderConfig("codex", { model: "gpt-6.2-astra", effort: "high" }, { env });
    st = loadState({ env });
    const eff = resolveEffectiveConfig(st, { sessionId: "conv-f", cwd: dir });
    assert.deepEqual(eff.codex, { model: "gpt-6.2-astra", effort: "high", fast: true });
    assert.equal(eff.scope, "global");
    assert.equal(eff.hostSessionId, "conv-f");

    setSessionRoute("conv-f", { mode: "codex", codex: { effort: "low" } }, { env });
    assert.deepEqual(loadState({ env }).conversations["conv-f"].codex, { fast: true, effort: "low" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("clearSessionRoute drops the override but keeps the conversation's delegated threads", () => {
  const { dir, env } = makeEnv();
  try {
    setMode("claude", { env });
    setSessionRoute("conv-i", { mode: "codex", codex: { fast: true } }, { env });
    setSessionId("codex", "thr-i", { cwd: dir, hostSessionId: "conv-i", env });
    const st = clearSessionRoute("conv-i", { env });
    const conv = st.conversations["conv-i"];
    assert.equal(conv.mode, null);
    assert.equal(conv.codex, null);
    assert.equal(conv.sessions.codex, "thr-i");
    const eff = resolveEffectiveConfig(st, { sessionId: "conv-i", cwd: dir });
    assert.equal(eff.mode, "claude");
    assert.equal(eff.scope, "global");
    assert.equal(eff.codex.fast, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("applyRouteChange validates everything first: an invalid second field writes nothing", () => {
  const { dir, env } = makeEnv();
  try {
    loadState({ env });
    const before = fs.readFileSync(getStatePath(env), "utf8");
    assert.throws(
      () =>
        applyRouteChange(
          { scope: "global", mode: "codex+claude", codex: { model: "gpt-x" }, claude: { effort: "bogus" } },
          { env }
        ),
      /Invalid effort/
    );
    assert.throws(() => applyRouteChange({ scope: "session", sessionId: "", mode: "codex" }, { env }));
    assert.throws(() => applyRouteChange({ scope: "workspace", cwd: dir, codex: { fast: true } }, { env }));
    assert.equal(fs.readFileSync(getStatePath(env), "utf8"), before);
    assert.ok(!loadState({ env }).catalog.codexModels.includes("gpt-x"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("use --global only changes the global layer and leaves the workspace override alone", () => {
  const { dir, env } = makeEnv();
  try {
    setMode("claude", { workspace: true, cwd: dir, env });
    setMode("codex", { env });
    const st = loadState({ env });
    assert.equal(st.mode, "codex");
    assert.equal(st.workspaces[path.resolve(dir)].mode, "claude");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent updateState from several processes loses no update", async () => {
  const { dir, env } = makeEnv();
  const procs = 6;
  const perProc = 20;
  try {
    const script = `
      const { setSessionId } = await import(${JSON.stringify(STATE_MODULE)});
      const id = process.argv[1];
      for (let j = 0; j < ${perProc}; j += 1) {
        setSessionId("codex", "thr-" + id + "-" + j, { hostSessionId: "p" + id + "-" + j });
      }
    `;
    await Promise.all(
      Array.from({ length: procs }, (_, i) =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", script, String(i)], {
            env,
            stdio: ["ignore", "ignore", "pipe"],
          });
          let err = "";
          child.stderr.on("data", (c) => (err += c));
          child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err || `exit ${code}`))));
        })
      )
    );
    const st = loadState({ env });
    assert.equal(Object.keys(st.conversations).length, procs * perProc);
    for (let i = 0; i < procs; i += 1) {
      for (let j = 0; j < perProc; j += 1) {
        assert.equal(st.conversations[`p${i}-${j}`].sessions.codex, `thr-${i}-${j}`);
      }
    }
    assert.equal(fs.existsSync(getLockPath(env)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a stale lock file left by a crashed process is cleaned up", () => {
  const { dir, env } = makeEnv();
  try {
    loadState({ env });
    fs.writeFileSync(getLockPath(env), "99999 crashed\n");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(getLockPath(env), old, old);
    setMode("codex", { env });
    assert.equal(loadState({ env }).mode, "codex");
    assert.equal(fs.existsSync(getLockPath(env)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a corrupt state.json is left untouched on read and backed up before being reset on write", () => {
  const { dir, env } = makeEnv();
  const origWrite = process.stderr.write;
  let warned = "";
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(getStatePath(env), '{"mode": "codex", oops');
    process.stderr.write = (chunk) => {
      warned += chunk;
      return true;
    };
    const st = loadState({ env });
    assert.equal(st.mode, "off");
    assert.match(warned, /not valid JSON/);
    // Read path is side-effect-free
    assert.equal(fs.readFileSync(getStatePath(env), "utf8"), '{"mode": "codex", oops');

    // Write path backs up inside the lock before writing the new state
    setMode("codex", { env });
    process.stderr.write = origWrite;
    const backups = fs.readdirSync(getBackupDir(env)).filter((f) => f.startsWith("state.corrupt."));
    assert.equal(backups.length, 1);
    assert.equal(
      fs.readFileSync(path.join(getBackupDir(env), backups[0]), "utf8"),
      '{"mode": "codex", oops'
    );
    assert.equal(JSON.parse(fs.readFileSync(getStatePath(env), "utf8")).mode, "codex");
    loadState({ env });
    assert.equal(fs.readdirSync(getBackupDir(env)).length, 1);
  } finally {
    process.stderr.write = origWrite;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
