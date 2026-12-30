import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getStatePath, loadState, setSessionRoute } from "../src/state.mjs";

const BIN = fileURLToPath(new URL("../bin/agent-router.mjs", import.meta.url));

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-cli-"));
  const env = {
    ...process.env,
    HOME: dir,
    AGENT_ROUTER_HOME: dir,
    AGENT_ROUTER_NO_AUTO_UPDATE: "1",
    NO_COLOR: "1",
  };
  delete env.AGENT_ROUTER_SESSION_ID;
  delete env.AGENT_ROUTER_DEPTH;
  delete env.CODEX_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  return { dir, env };
}

function runCli(args, { env, input, cwd, keepStdinOpen = false, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`agent-router ${args.join(" ")} timed out`));
    }, timeoutMs);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (input !== undefined) child.stdin.write(input);
    if (!keepStdinOpen) child.stdin.end();
  });
}

// A stand-in `codex` binary speaking `app-server --stdio` JSON-RPC: echoes the
// turn/start text back as the agent message, so the test sees exactly what
// reached the delegate.
function installFakeCodex(dir, env) {
  const fake = path.join(dir, "fake-codex.mjs");
  fs.writeFileSync(
    fake,
    `#!${process.execPath}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake" } }));
    } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-fake" } } }));
    } else if (msg.method === "turn/start") {
      const prompt = msg.params?.input?.[0]?.text || "";
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t1", status: "inProgress" } } }));
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/completed", params: { item: { id: "i1", type: "agentMessage", text: "GOT<" + prompt + ">" } } }));
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "t1", status: "completed", items: [] } } }));
    }
  }
});
`
  );
  fs.chmodSync(fake, 0o755);
  const st = loadState({ env });
  st.providers.codex.bin = fake;
  fs.writeFileSync(getStatePath(env), JSON.stringify(st, null, 2));
}

test("run reads a prompt with quotes, backticks and $ verbatim from stdin", async () => {
  const { dir, env } = makeEnv();
  try {
    installFakeCodex(dir, env);
    const prompt = `Fix "parse('a')" in \`src/x.js\`; keep $HOME and \\n literal\nsecond line`;

    const dash = await runCli(["run", "codex", "--session", "s-run", "--cwd", dir, "-"], { env, input: prompt });
    assert.equal(dash.code, 0, dash.stderr);
    assert.equal(dash.stdout, `GOT<${prompt}>\n`);
    assert.equal(loadState({ env }).conversations["s-run"].sessions.codex, "thr-fake");

    const implicit = await runCli(["run", "codex", "--cwd", dir], { env, input: prompt });
    assert.equal(implicit.code, 0, implicit.stderr);
    assert.equal(implicit.stdout, `GOT<${prompt}>\n`);

    // Exactly what the injected one-liner tells the model to run: a quoted heredoc.
    const sh = await new Promise((resolve) => {
      const child = spawn(
        "/bin/sh",
        ["-c", `"${process.execPath}" "${BIN}" run codex --cwd "${dir}" - <<'AGENT_ROUTER_EOF'\n${prompt}\nAGENT_ROUTER_EOF\n`],
        { env }
      );
      let out = "";
      child.stdout.on("data", (c) => (out += c));
      child.on("close", (code) => resolve({ code, out }));
    });
    assert.equal(sh.code, 0);
    assert.equal(sh.out, `GOT<${prompt}\n>\n`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects unknown flags and conflicting scopes without writing", async () => {
  const { dir, env } = makeEnv();
  try {
    loadState({ env });
    const before = fs.readFileSync(getStatePath(env), "utf8");

    const typo = await runCli(["use", "codex", "--sesion", "abc"], { env });
    assert.equal(typo.code, 1);
    assert.match(typo.stderr, /Unknown option "--sesion"/);

    const conflict = await runCli(["use", "codex", "--global", "--workspace"], { env });
    assert.equal(conflict.code, 1);

    const ambiguous = await runCli(["use", "codex+claude", "--fast", "on"], { env });
    assert.equal(ambiguous.code, 1);

    const halfBad = await runCli(["use", "codex", "--codex-model", "gpt-z", "--claude-effort", "bogus"], { env });
    assert.equal(halfBad.code, 1);
    assert.match(halfBad.stderr, /Invalid effort/);

    const inheritNoSession = await runCli(["inherit"], { env });
    assert.equal(inheritNoSession.code, 1);
    assert.match(inheritNoSession.stderr, /inherit 需要会话/);

    const runTypo = await runCli(["run", "codex", "--sesion", "x", "hello"], { env });
    assert.equal(runTypo.code, 1);
    assert.match(runTypo.stderr, /Unknown option/);

    assert.equal(fs.readFileSync(getStatePath(env), "utf8"), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI use/inherit report session overrides and follow the global default again", async () => {
  const { dir, env } = makeEnv();
  try {
    setSessionRoute("s-cli", { mode: "claude" }, { env });

    const g = await runCli(["use", "codex", "--global"], {
      env: { ...env, AGENT_ROUTER_SESSION_ID: "s-cli" },
    });
    assert.equal(g.code, 0, g.stderr);
    assert.match(g.stdout, /✓ 全局默认 → Codex/);
    assert.match(g.stdout, /当前会话仍覆盖为 Claude/);
    assert.match(g.stdout, /agent-router inherit --session s-cli/);

    const inh = await runCli(["use", "inherit", "--session", "s-cli"], { env });
    assert.equal(inh.code, 0, inh.stderr);
    assert.match(inh.stdout, /已取消覆盖，恢复跟随全局默认 → Codex/);

    const set = await runCli(["set", "codex", "--fast", "--session", "s-cli"], { env });
    assert.equal(set.code, 0, set.stderr);
    assert.deepEqual(loadState({ env }).conversations["s-cli"].codex, { fast: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("status --statusline does not hang on an idle stdin pipe and handles empty input", async () => {
  const { dir, env } = makeEnv();
  try {
    const started = Date.now();
    const idle = await runCli(["status", "--statusline", "--host", "agy"], { env, keepStdinOpen: true, timeoutMs: 5000 });
    assert.equal(idle.code, 0, idle.stderr);
    assert.match(idle.stdout, /Router: OFF/);
    assert.ok(Date.now() - started < 4000);

    const empty = await runCli(["status", "--statusline"], { env, input: "" });
    assert.equal(empty.code, 0);
    assert.match(empty.stdout, /Router: OFF/);

    setSessionRoute("sl-1", { mode: "codex" }, { env });
    const piped = await runCli(["status", "--statusline"], {
      env,
      input: JSON.stringify({ session_id: "sl-1", cwd: dir }),
    });
    assert.match(piped.stdout, /Router: Codex/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI sync and update --auto/--interval manage live catalogs and auto-update settings", async () => {
  const { dir, env } = makeEnv();
  try {
    fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".codex", "models_cache.json"),
      JSON.stringify({
        fetched_at: "2026-12-30T06:00:00Z",
        models: [
          { slug: "gpt-6.3-astra", visibility: "list", priority: 1, supported_reasoning_levels: [{ effort: "ultra" }] },
        ],
      })
    );

    const syncRes = await runCli(["sync", "--no-probe"], { env });
    assert.equal(syncRes.code, 0, syncRes.stderr);
    assert.match(syncRes.stdout, /gpt-6\.3-astra/);

    const disableRes = await runCli(["update", "--auto", "off", "--interval", "12"], { env });
    assert.equal(disableRes.code, 0, disableRes.stderr);
    assert.match(disableRes.stdout, /关闭.*12 小时/);
    const st = loadState({ env });
    assert.deepEqual(st.autoUpdate, { enabled: false, intervalHours: 12 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --version and Claude plugin version match package.json", async () => {
  const { dir, env } = makeEnv();
  try {
    const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const plugin = JSON.parse(fs.readFileSync(new URL("../adapters/claude/.claude-plugin/plugin.json", import.meta.url), "utf8"));
    const verRes = await runCli(["--version"], { env });
    assert.equal(verRes.code, 0);
    assert.equal(verRes.stdout.trim(), version);
    assert.equal(plugin.version, version);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
