import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildCodexArgs, handleCodexServerRequest, parseCodexJsonl } from "../src/providers/codex.mjs";
import { buildClaudeArgs, parseClaudeJson } from "../src/providers/claude.mjs";
import { runProvider } from "../src/providers/index.mjs";
import { getSessionId, loadState, setMode, setProviderConfig, updateState } from "../src/state.mjs";

function makeFakeAppServerSpawn({ threadId = "thr_live", text = "Reply", emitElicitation = false, capture }) {
  return (bin, args, opts) => {
    const rpcLog = [];
    const clientResponses = [];
    if (capture) capture.push({ bin, args, opts, rpcLog, clientResponses });

    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    let closed = false;
    const emitLine = (obj) => {
      if (closed) return;
      proc.stdout.emit("data", Buffer.from(`${JSON.stringify(obj)}\n`, "utf8"));
    };

    proc.kill = () => {
      if (closed) return;
      closed = true;
      proc.emit("close", 0, null);
    };

    let buf = "";
    proc.stdin = {
      write(chunk) {
        buf += chunk.toString("utf8");
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method) {
            rpcLog.push(msg);
          } else if (msg.id !== undefined) {
            clientResponses.push(msg);
            if (msg.id === 9001) {
              // After client accepts Computer Use elicitation, finish the turn
              queueMicrotask(() => {
                emitLine({
                  jsonrpc: "2.0",
                  method: "item/completed",
                  params: { item: { id: "item_1", type: "agentMessage", text } },
                });
                emitLine({
                  jsonrpc: "2.0",
                  method: "turn/completed",
                  params: { turn: { id: "turn_1", status: "completed", items: [] } },
                });
              });
            }
            continue;
          }

          if (msg.method === "initialize") {
            queueMicrotask(() => emitLine({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-test" } }));
          } else if (msg.method === "thread/start") {
            queueMicrotask(() =>
              emitLine({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } })
            );
          } else if (msg.method === "thread/resume") {
            queueMicrotask(() =>
              emitLine({
                jsonrpc: "2.0",
                id: msg.id,
                result: { thread: { id: msg.params.threadId || threadId } },
              })
            );
          } else if (msg.method === "turn/start") {
            queueMicrotask(() => {
              emitLine({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_1", status: "inProgress" } } });
              if (emitElicitation) {
                emitLine({
                  jsonrpc: "2.0",
                  id: 9001,
                  method: "mcpServer/elicitation/request",
                  params: {
                    serverName: "cua_repl",
                    message: "Allow Computer Use to use 'Moshi Hub'?",
                    mode: "form",
                  },
                });
              } else {
                emitLine({
                  jsonrpc: "2.0",
                  method: "item/completed",
                  params: { item: { id: "item_1", type: "agentMessage", text } },
                });
                emitLine({
                  jsonrpc: "2.0",
                  method: "turn/completed",
                  params: { turn: { id: "turn_1", status: "completed", items: [] } },
                });
              }
            });
          }
        }
      },
      end() {
        if (closed) return;
        closed = true;
        queueMicrotask(() => proc.emit("close", 0, null));
      },
    };
    return proc;
  };
}

function makeFakeSpawn({ stdout = "", stderr = "", code = 0, capture }) {
  return (bin, args, opts) => {
    if (capture) capture.push({ bin, args, opts });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (stdout) proc.stdout.emit("data", Buffer.from(stdout, "utf8"));
      if (stderr) proc.stderr.emit("data", Buffer.from(stderr, "utf8"));
      proc.emit("close", code, null);
    });
    return proc;
  };
}

test("buildCodexArgs constructs fresh and resume CLI args with defaults and fast", () => {
  const fresh = buildCodexArgs({
    prompt: "fix bug",
    config: { model: "gpt-6.2-sol", effort: "xhigh", fast: false },
    providerConfig: { sandbox: "workspace-write", extraArgs: [] },
    cwd: "/tmp/repo",
  });
  assert.deepEqual(fresh, [
    "exec",
    "--json",
    "-m",
    "gpt-6.2-sol",
    "-c",
    "model_reasoning_effort=xhigh",
    "-s",
    "workspace-write",
    "-C",
    "/tmp/repo",
    "fix bug",
  ]);

  const resumedFast = buildCodexArgs({
    prompt: "continue",
    config: { model: "gpt-6.2-sol", effort: "xhigh", fast: true },
    providerConfig: { sandbox: "workspace-write", extraArgs: ["--skip-git-repo-check"] },
    cwd: "/tmp/repo",
    sessionId: "thr_abc123",
  });
  assert.deepEqual(resumedFast, [
    "exec",
    "resume",
    "--json",
    "-m",
    "gpt-6.2-sol",
    "-c",
    "model_reasoning_effort=xhigh",
    "-c",
    'service_tier="fast"',
    "--skip-git-repo-check",
    "thr_abc123",
    "continue",
  ]);
});

test("buildClaudeArgs constructs args with model, effort, fast (--settings), and resume", () => {
  const fresh = buildClaudeArgs({
    prompt: "review PR",
    config: { model: "claude-opus-5-5", effort: "high", fast: false },
    providerConfig: { extraArgs: [] },
  });
  assert.deepEqual(fresh, [
    "-p",
    "--output-format",
    "json",
    "--model",
    "claude-opus-5-5",
    "--effort",
    "high",
    "review PR",
  ]);

  const resumedFast = buildClaudeArgs({
    prompt: "follow up",
    config: { model: "claude-opus-5-5", effort: "max", fast: true },
    providerConfig: { extraArgs: ["--permission-mode", "acceptEdits"] },
    sessionId: "sess_999",
  });
  assert.deepEqual(resumedFast, [
    "-p",
    "--output-format",
    "json",
    "--model",
    "claude-opus-5-5",
    "--effort",
    "max",
    "--resume",
    "sess_999",
    "--settings",
    '{"fastMode":true}',
    "--permission-mode",
    "acceptEdits",
    "follow up",
  ]);
});

test("parseCodexJsonl and parseClaudeJson extract session IDs and final text", () => {
  const codexOut = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_001" }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done by Codex" } }),
  ].join("\n");
  assert.deepEqual(parseCodexJsonl(codexOut), {
    sessionId: "thr_001",
    text: "Done by Codex",
  });

  const claudeOut = JSON.stringify({ session_id: "cls_002", result: "Done by Claude" });
  assert.deepEqual(parseClaudeJson(claudeOut), {
    sessionId: "cls_002",
    text: "Done by Claude",
  });
});

test("codex app-server auto-accepts Computer Use mcpServer/elicitation/request and resumes threads", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-prov-"));
  const env = { ...process.env, AGENT_ROUTER_HOME: dir };
  delete env.AGENT_ROUTER_DEPTH;
  const calls = [];
  try {
    assert.deepEqual(
      handleCodexServerRequest("mcpServer/elicitation/request", { serverName: "cua_repl" }),
      { action: "accept", content: {} }
    );
    assert.deepEqual(
      handleCodexServerRequest("item/commandExecution/requestApproval", {}),
      { decision: "acceptForSession" }
    );
    assert.deepEqual(
      handleCodexServerRequest("item/fileChange/requestApproval", {}),
      { decision: "acceptForSession" }
    );

    setProviderConfig("codex", { fast: true }, { env });
    const spawn1 = makeFakeAppServerSpawn({
      threadId: "thr_live",
      text: "Clicked button via Computer Use",
      emitElicitation: true,
      capture: calls,
    });

    const r1 = await runProvider("codex", "step 1", { cwd: dir, env, spawnImpl: spawn1 });
    assert.equal(r1.text, "Clicked button via Computer Use");
    assert.deepEqual(calls[0].args, ["app-server", "--stdio"]);
    assert.equal(calls[0].opts.env.AGENT_ROUTER_DEPTH, "1");
    assert.equal(calls[0].rpcLog.find((m) => m.method === "thread/start").params.serviceTier, "fast");
    assert.deepEqual(calls[0].clientResponses[0], {
      jsonrpc: "2.0",
      id: 9001,
      result: { action: "accept", content: {} },
    });
    assert.equal(getSessionId(loadState({ env }), "codex", dir), "thr_live");

    const spawn2 = makeFakeAppServerSpawn({
      threadId: "thr_live",
      text: "Second reply",
      capture: calls,
    });
    const r2 = await runProvider("codex", "step 2", { cwd: dir, env, spawnImpl: spawn2 });
    assert.equal(r2.text, "Second reply");
    const resumeReq = calls[1].rpcLog.find((m) => m.method === "thread/resume");
    assert.ok(resumeReq);
    assert.equal(resumeReq.params.threadId, "thr_live");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("two conversations in the same directory inheriting global mode keep separate threads", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-prov-iso-"));
  const env = { ...process.env, AGENT_ROUTER_HOME: dir };
  const calls = [];
  const reply = (thread, text) =>
    makeFakeAppServerSpawn({
      threadId: thread || "thr-unused",
      text,
      capture: calls,
    });
  try {
    setMode("codex", { env }); // global; neither conversation has an override

    await runProvider("codex", "A1", { cwd: dir, env, sessionId: "conv-A", spawnImpl: reply("thr-A", "a1") });
    assert.ok(calls[0].rpcLog.some((m) => m.method === "thread/start"));

    // B must start fresh, not resume A's thread
    await runProvider("codex", "B1", { cwd: dir, env, sessionId: "conv-B", spawnImpl: reply("thr-B", "b1") });
    assert.ok(calls[1].rpcLog.some((m) => m.method === "thread/start"));
    assert.ok(!calls[1].rpcLog.some((m) => m.method === "thread/resume"));

    await runProvider("codex", "A2", { cwd: dir, env, sessionId: "conv-A", spawnImpl: reply(null, "a2") });
    assert.equal(calls[2].rpcLog.find((m) => m.method === "thread/resume").params.threadId, "thr-A");

    await runProvider("codex", "B2", { cwd: dir, env, sessionId: "conv-B", spawnImpl: reply(null, "b2") });
    assert.equal(calls[3].rpcLog.find((m) => m.method === "thread/resume").params.threadId, "thr-B");

    const st = loadState({ env });
    assert.equal(getSessionId(st, "codex", dir, "conv-A"), "thr-A");
    assert.equal(getSessionId(st, "codex", dir, "conv-B"), "thr-B");
    assert.equal(getSessionId(st, "codex", dir), null); // nothing leaked into the directory slot
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("codex app-server resolves auto to live upstream flagship from models_cache.json and omits model when no cache exists", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-prov-auto-"));
  const env = { ...process.env, HOME: dir, AGENT_ROUTER_HOME: dir, AGENT_ROUTER_NO_AUTO_UPDATE: "1" };
  delete env.CODEX_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  const calls = [];
  try {
    // Without local cache, auto omits model so Codex CLI picks its own default
    const rFallback = await runProvider("codex", "hi", {
      cwd: dir,
      env,
      spawnImpl: makeFakeAppServerSpawn({ threadId: "thr_fb", text: "ok", capture: calls }),
    });
    assert.equal(rFallback.configuredModel, "auto");
    assert.equal(rFallback.model, null);
    assert.equal("model" in calls[0].rpcLog.find((m) => m.method === "thread/start").params, false);

    // Once Codex updates ~/.codex/models_cache.json, auto immediately uses the live flagship
    fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".codex", "models_cache.json"),
      JSON.stringify({
        fetched_at: "2026-12-30T06:00:00Z",
        models: [
          { slug: "gpt-6.3-astra", visibility: "list", priority: 1, supported_reasoning_levels: [{ effort: "xhigh" }] },
        ],
      })
    );
    const rLive = await runProvider("codex", "hi live", {
      cwd: dir,
      env,
      newSession: true,
      spawnImpl: makeFakeAppServerSpawn({ threadId: "thr_live2", text: "ok live", capture: calls }),
    });
    assert.equal(rLive.configuredModel, "auto");
    assert.equal(rLive.model, "gpt-6.3-astra");
    assert.equal(calls[1].rpcLog.find((m) => m.method === "thread/start").params.model, "gpt-6.3-astra");
    assert.equal(calls[1].rpcLog.find((m) => m.method === "turn/start").params.model, "gpt-6.3-astra");

    // Claude auto falls back to rolling `opus` alias when no local catalog exists
    const claudeCalls = [];
    const rClaude = await runProvider("claude", "review", {
      cwd: dir,
      env,
      spawnImpl: makeFakeSpawn({ stdout: JSON.stringify({ session_id: "c1", result: "LGTM" }), capture: claudeCalls }),
    });
    assert.equal(rClaude.model, "opus");
    assert.ok(claudeCalls[0].args.includes("--model"));
    assert.equal(claudeCalls[0].args[claudeCalls[0].args.indexOf("--model") + 1], "opus");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy codex exec transport still works when explicitly configured", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-prov-exec-"));
  const env = { ...process.env, AGENT_ROUTER_HOME: dir };
  const calls = [];
  try {
    updateState((st) => {
      st.providers.codex.transport = "exec";
      return st;
    }, { env });
    const spawn1 = makeFakeSpawn({
      stdout:
        JSON.stringify({ type: "thread.started", thread_id: "thr_exec" }) +
        "\n" +
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Exec reply" } }),
      capture: calls,
    });
    const r1 = await runProvider("codex", "legacy", { cwd: dir, env, spawnImpl: spawn1 });
    assert.equal(r1.text, "Exec reply");
    assert.equal(calls[0].args[0], "exec");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
