import { spawn } from "node:child_process";
import { discoverCatalog, resolveTargetModel } from "../catalog.mjs";
import {
  getSessionId,
  loadState,
  normalizeCwd,
  resolveEffectiveConfig,
  setSessionId,
} from "../state.mjs";
import { codexProvider } from "./codex.mjs";
import { claudeProvider } from "./claude.mjs";

const PROVIDERS = new Map([
  ["codex", codexProvider],
  ["claude", claudeProvider],
]);

export function registerProvider(name, adapter) {
  PROVIDERS.set(name, adapter);
}

export function getProvider(name) {
  return PROVIDERS.get(name) || null;
}

export function listProviders() {
  return [...PROVIDERS.keys()];
}

export function buildChildEnv(env = process.env) {
  const currentDepth = Number(env?.AGENT_ROUTER_DEPTH);
  const nextDepth = Number.isFinite(currentDepth) && currentDepth > 0 ? currentDepth + 1 : 1;
  return {
    ...env,
    AGENT_ROUTER_DEPTH: String(nextDepth),
  };
}

function summarizeLines(text, maxLines = 8) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  if (lines.length === 0) return "";
  return lines.slice(0, maxLines).join("\n");
}

export function execSubprocess(bin, args, { cwd, env = process.env, spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(bin, args, {
      cwd,
      env: buildChildEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (err && err.code === "ENOENT") {
        reject(
          new Error(
            `[agent-router] Failed to launch "${bin}": binary not found in PATH. Install it or configure providers.<name>.bin in ~/.agent-router/state.json.`
          )
        );
        return;
      }
      reject(new Error(`[agent-router] Failed to spawn "${bin}": ${err.message}`));
    });

    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve({ stdout, stderr, code: 0 });
        return;
      }
      const detail = summarizeLines(stderr) || summarizeLines(stdout) || "(no error output)";
      const exitDesc = signal ? `signal ${signal}` : `exit code ${code}`;
      reject(new Error(`[agent-router] "${bin}" failed (${exitDesc}):\n${detail}`));
    });
  });
}

export async function runProvider(
  target,
  prompt,
  { cwd = process.cwd(), sessionId = null, newSession = false, env = process.env, spawnImpl = spawn } = {}
) {
  const provider = getProvider(target);
  if (!provider) {
    throw new Error(
      `Unsupported target "${target}". Available targets: ${listProviders().join(", ")}`
    );
  }
  if (!prompt || !String(prompt).trim()) {
    throw new Error(`Missing prompt. Usage: agent-router run ${target} "<prompt>"`);
  }

  const resolvedCwd = normalizeCwd(cwd);
  const liveCatalog = discoverCatalog({ env });
  const state = loadState({ env, catalog: liveCatalog });
  const effective = resolveEffectiveConfig(state, { sessionId, cwd: resolvedCwd });
  const modelInfo = resolveTargetModel(target, effective[target].model, liveCatalog);
  const config = {
    ...effective[target],
    model: modelInfo.resolved,
  };
  const providerConfig = state.providers?.[target] || {};
  const bin = providerConfig.bin || target;
  const existingSessionId = newSession ? null : getSessionId(state, target, resolvedCwd, sessionId);

  const childEnv = buildChildEnv(env);
  if (typeof provider.run === "function") {
    const customPromise = provider.run({
      bin,
      prompt: String(prompt),
      config,
      providerConfig,
      cwd: resolvedCwd,
      sessionId: existingSessionId,
      newSession,
      childEnv,
      spawnImpl,
    });
    if (customPromise) {
      const res = await customPromise;
      if (res.sessionId) {
        setSessionId(target, res.sessionId, { cwd: resolvedCwd, hostSessionId: sessionId, env });
      }
      return {
        target,
        bin,
        args: res.args || [],
        cwd: resolvedCwd,
        model: modelInfo.resolved,
        configuredModel: modelInfo.configured,
        sessionId: res.sessionId || existingSessionId,
        text: res.text,
        stderr: res.stderr || "",
      };
    }
  }

  const args = provider.buildArgs({
    prompt: String(prompt),
    config,
    providerConfig,
    cwd: resolvedCwd,
    sessionId: existingSessionId,
    newSession,
  });

  const { stdout, stderr } = await execSubprocess(bin, args, {
    cwd: resolvedCwd,
    env,
    spawnImpl,
  });

  const parsed = provider.parseOutput(stdout);
  if (parsed.sessionId) {
    setSessionId(target, parsed.sessionId, { cwd: resolvedCwd, hostSessionId: sessionId, env });
  }

  return {
    target,
    bin,
    args,
    cwd: resolvedCwd,
    model: modelInfo.resolved,
    configuredModel: modelInfo.configured,
    sessionId: parsed.sessionId || existingSessionId,
    text: parsed.text,
    stderr,
  };
}
