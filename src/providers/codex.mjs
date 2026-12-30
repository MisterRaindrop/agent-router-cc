import { spawn } from "node:child_process";
import { isAutoModel } from "../catalog.mjs";
import { VERSION } from "../version.mjs";

export function buildCodexArgs({
  prompt,
  config,
  providerConfig = {},
  cwd,
  sessionId = null,
  newSession = false,
}) {
  const model = config.model && !isAutoModel(config.model) ? String(config.model).trim() : null;
  const effort = config.effort;
  const fast = Boolean(config.fast);
  const sandbox = providerConfig.sandbox || "workspace-write";
  const extraArgs = Array.isArray(providerConfig.extraArgs) ? providerConfig.extraArgs : [];

  const commonFlags = ["--json"];
  if (model) {
    commonFlags.push("-m", model);
  }
  if (effort) {
    commonFlags.push("-c", `model_reasoning_effort=${effort}`);
  }
  if (fast) {
    commonFlags.push("-c", 'service_tier="fast"');
  }

  if (sessionId && !newSession) {
    return ["exec", "resume", ...commonFlags, ...extraArgs, sessionId, prompt];
  }

  return [
    "exec",
    ...commonFlags,
    "-s",
    sandbox,
    "-C",
    cwd,
    ...extraArgs,
    prompt,
  ];
}

export function buildCodexAppServerArgs({ providerConfig = {} } = {}) {
  const extraArgs = Array.isArray(providerConfig.extraArgs) ? providerConfig.extraArgs : [];
  return ["app-server", "--stdio", ...extraArgs];
}

// Auto-approve server-initiated requests in non-interactive delegated runs,
// including MCP elicitation prompts from Codex's built-in Computer Use (cua_repl).
export function handleCodexServerRequest(method, params = {}) {
  if (method === "mcpServer/elicitation/request") {
    return { action: "accept", content: {} };
  }
  if (method === "item/commandExecution/requestApproval") {
    return { decision: "acceptForSession" };
  }
  if (method === "item/fileChange/requestApproval") {
    return { decision: "acceptForSession" };
  }
  if (method === "item/permissions/requestApproval") {
    return { permissions: params?.permissions || {}, scope: "session" };
  }
  if (method === "execCommandApproval" || method === "applyPatchApproval") {
    return { decision: "approved" };
  }
  return null;
}

function extractItemText(item) {
  if (!item || typeof item !== "object") return null;
  if (typeof item.text === "string" && item.text.trim()) {
    return item.text;
  }
  if (Array.isArray(item.content)) {
    const parts = item.content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part.text === "string") return part.text;
        return "";
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join("\n");
  }
  return null;
}

function isAgentMessageItem(item) {
  return (
    item &&
    (item.type === "agentMessage" ||
      item.type === "agent_message" ||
      item.type === "assistant_message" ||
      item.type === "message")
  );
}

export function parseCodexJsonl(stdout) {
  const lines = String(stdout || "").split(/\r?\n/);
  let threadId = null;
  let lastAgentMessage = null;
  let lastGenericText = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }

    if (!threadId) {
      if (typeof evt.thread_id === "string" && evt.thread_id) {
        threadId = evt.thread_id;
      } else if (typeof evt.session_id === "string" && evt.session_id) {
        threadId = evt.session_id;
      } else if (evt.thread && typeof evt.thread.id === "string" && evt.thread.id) {
        threadId = evt.thread.id;
      }
    }

    if (evt.type === "item.completed" && evt.item) {
      const text = extractItemText(evt.item);
      if (text) {
        if (isAgentMessageItem(evt.item)) {
          lastAgentMessage = text;
        } else {
          lastGenericText = text;
        }
      }
    } else if (typeof evt.output_text === "string" && evt.output_text.trim()) {
      lastAgentMessage = evt.output_text;
    } else if (typeof evt.result === "string" && evt.result.trim()) {
      lastAgentMessage = evt.result;
    }
  }

  const text = lastAgentMessage ?? lastGenericText ?? String(stdout || "").trim();
  return {
    sessionId: threadId,
    text,
  };
}

function summarizeLines(text, maxLines = 8) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  return lines.slice(0, maxLines).join("\n");
}

export function runCodexAppServer({
  bin = "codex",
  prompt,
  config,
  providerConfig = {},
  cwd,
  sessionId = null,
  newSession = false,
  childEnv = process.env,
  spawnImpl = spawn,
}) {
  const args = buildCodexAppServerArgs({ providerConfig });
  const sandbox = providerConfig.sandbox || "workspace-write";
  const serviceTier = config.fast ? "fast" : null;

  return new Promise((resolve, reject) => {
    const child = spawnImpl(bin, args, {
      cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let settled = false;
    let stdoutBuf = "";
    let stderr = "";
    let nextId = 1;
    let threadId = sessionId && !newSession ? sessionId : null;
    let activeTurnId = null;
    let lastAgentMessage = null;
    let deltaText = "";
    const pending = new Map();

    const shutdownChild = () => {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }, 200);
      timer.unref?.();
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      for (const entry of pending.values()) {
        entry.reject(err);
      }
      pending.clear();
      shutdownChild();
      reject(err);
    };

    const succeed = (text) => {
      if (settled) return;
      settled = true;
      pending.clear();
      shutdownChild();
      resolve({
        args,
        sessionId: threadId,
        text: String(text || "").trim(),
        stderr,
      });
    };

    const writeMessage = (msg) => {
      if (settled || !child.stdin) return;
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      } catch (err) {
        fail(new Error(`[agent-router] Failed writing to "${bin}" app-server: ${err.message}`));
      }
    };

    const sendRequest = (method, params) => {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej, method });
        writeMessage({ jsonrpc: "2.0", id, method, params });
      });
    };

    const sendNotification = (method, params = {}) => {
      writeMessage({ jsonrpc: "2.0", method, params });
    };

    const handleMessage = (msg) => {
      if (!msg || typeof msg !== "object") return;

      // Response to our outgoing JSON-RPC request
      if (msg.id !== undefined && msg.method === undefined) {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.error) {
          const errMsg = msg.error.message || JSON.stringify(msg.error);
          entry.reject(new Error(`[agent-router] codex app-server ${entry.method} failed: ${errMsg}`));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      // Server -> Client JSON-RPC request (approvals & MCP elicitations)
      if (msg.id !== undefined && typeof msg.method === "string") {
        const result = handleCodexServerRequest(msg.method, msg.params);
        if (result !== null) {
          writeMessage({ jsonrpc: "2.0", id: msg.id, result });
        } else {
          writeMessage({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Unsupported client request method: ${msg.method}` },
          });
        }
        return;
      }

      // Server -> Client notification
      if (typeof msg.method === "string") {
        const params = msg.params || {};
        if (msg.method === "item/agentMessage/delta" && typeof params.delta === "string") {
          deltaText += params.delta;
        } else if (msg.method === "item/completed" && isAgentMessageItem(params.item)) {
          const text = extractItemText(params.item);
          if (text) lastAgentMessage = text;
        } else if (msg.method === "turn/completed") {
          const turn = params.turn || {};
          if (activeTurnId && turn.id && turn.id !== activeTurnId) return;
          if (turn.status === "failed" || turn.status === "interrupted") {
            const reason = turn.error?.message || `turn ${turn.status}`;
            fail(new Error(`[agent-router] codex turn failed: ${reason}`));
            return;
          }
          if (!lastAgentMessage && Array.isArray(turn.items)) {
            for (const item of turn.items) {
              if (isAgentMessageItem(item)) {
                const text = extractItemText(item);
                if (text) lastAgentMessage = text;
              }
            }
          }
          succeed(lastAgentMessage ?? deltaText);
        }
      }
    };

    child.stdout?.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      for (;;) {
        const nl = stdoutBuf.indexOf("\n");
        if (nl === -1) break;
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line || !line.startsWith("{")) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        handleMessage(msg);
      }
    });

    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (err && err.code === "ENOENT") {
        fail(
          new Error(
            `[agent-router] Failed to launch "${bin}": binary not found in PATH. Install it or configure providers.codex.bin in ~/.agent-router/state.json.`
          )
        );
        return;
      }
      fail(new Error(`[agent-router] Failed to spawn "${bin}": ${err.message}`));
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      const detail = summarizeLines(stderr) || "(no error output)";
      const exitDesc = signal ? `signal ${signal}` : `exit code ${code}`;
      fail(
        new Error(
          `[agent-router] "${bin} app-server" exited before turn completed (${exitDesc}):\n${detail}`
        )
      );
    });

    (async () => {
      try {
        await sendRequest("initialize", {
          clientInfo: { name: "agent-router", version: VERSION },
        });
        sendNotification("initialized", {});

        const resolvedModel =
          config.model && !isAutoModel(config.model) ? String(config.model).trim() : null;
        const threadParams = {
          cwd,
          ...(resolvedModel ? { model: resolvedModel } : {}),
          sandbox,
          approvalPolicy: "never",
          ...(serviceTier ? { serviceTier } : {}),
        };
        const threadRes =
          threadId
            ? await sendRequest("thread/resume", { threadId, ...threadParams })
            : await sendRequest("thread/start", threadParams);

        const resolvedId = threadRes?.thread?.id || threadRes?.threadId || threadId;
        if (typeof resolvedId === "string" && resolvedId) {
          threadId = resolvedId;
        }
        if (!threadId) {
          throw new Error("[agent-router] codex app-server did not return a thread id.");
        }

        const turnRes = await sendRequest("turn/start", {
          threadId,
          cwd,
          ...(resolvedModel ? { model: resolvedModel } : {}),
          ...(config.effort ? { effort: config.effort } : {}),
          approvalPolicy: "never",
          input: [{ type: "text", text: String(prompt) }],
        });
        if (typeof turnRes?.turn?.id === "string" && turnRes.turn.id) {
          activeTurnId = turnRes.turn.id;
        }
      } catch (err) {
        fail(err);
      }
    })();
  });
}

export const codexProvider = {
  name: "codex",
  buildArgs: buildCodexArgs,
  parseOutput: parseCodexJsonl,
  run({ bin, prompt, config, providerConfig = {}, cwd, sessionId, newSession, childEnv, spawnImpl }) {
    if (providerConfig.transport === "exec") {
      return null;
    }
    return runCodexAppServer({
      bin,
      prompt,
      config,
      providerConfig,
      cwd,
      sessionId,
      newSession,
      childEnv,
      spawnImpl,
    });
  },
};
