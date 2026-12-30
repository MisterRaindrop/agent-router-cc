// Live upstream model & effort discovery for Codex CLI and Claude Code.
//
// Zero network requests on hot paths (hooks, statusLine, TUI startup): we read
// the local model catalogs that Codex (~/.codex/models_cache.json) and Claude
// Code (~/.claude/cache/model-catalog/*-cc.json) already keep fresh on disk,
// plus our own optional RPC snapshot (~/.agent-router/runtime/catalog-cache.json)
// populated by `agent-router sync`. When caches are missing or change shape, we
// fall back gracefully to built-in defaults.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VERSION } from "./version.mjs";

export const AUTO_MODEL = "auto";

export const FALLBACK_MODELS = {
  codex: ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"],
  claude: ["opus", "sonnet", "fable"],
};

export const FALLBACK_EFFORTS = {
  codex: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  claude: ["low", "medium", "high", "xhigh", "max"],
};

const MAX_PICKER_MODELS = 6;

export function isAutoModel(model) {
  return typeof model === "string" && model.trim().toLowerCase() === AUTO_MODEL;
}

export function getHomeDir(env = process.env) {
  if (env?.HOME && String(env.HOME).trim()) {
    return path.resolve(String(env.HOME).trim());
  }
  if (env?.USERPROFILE && String(env.USERPROFILE).trim()) {
    return path.resolve(String(env.USERPROFILE).trim());
  }
  return os.homedir();
}

export function getCodexHome(env = process.env) {
  if (env?.CODEX_HOME && String(env.CODEX_HOME).trim()) {
    return path.resolve(String(env.CODEX_HOME).trim());
  }
  return path.join(getHomeDir(env), ".codex");
}

export function getClaudeHome(env = process.env) {
  if (env?.CLAUDE_CONFIG_DIR && String(env.CLAUDE_CONFIG_DIR).trim()) {
    return path.resolve(String(env.CLAUDE_CONFIG_DIR).trim());
  }
  return path.join(getHomeDir(env), ".claude");
}

export function getCatalogCachePath(env = process.env) {
  const routerHome =
    env?.AGENT_ROUTER_HOME && String(env.AGENT_ROUTER_HOME).trim()
      ? path.resolve(String(env.AGENT_ROUTER_HOME).trim())
      : path.join(getHomeDir(env), ".agent-router");
  return path.join(routerHome, "runtime", "catalog-cache.json");
}

function dedupeStrings(items) {
  const seen = new Set();
  const out = [];
  for (const item of items || []) {
    if (typeof item !== "string") continue;
    const v = item.trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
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

function readCodexConfigModel(env) {
  const configPath = path.join(getCodexHome(env), "config.toml");
  try {
    const text = fs.readFileSync(configPath, "utf8");
    // Only inspect top-level keys (before the first [section] header).
    const topLevel = text.split(/^\s*\[/m)[0] || "";
    const modelMatch = topLevel.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    const effortMatch = topLevel.match(/^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m);
    return {
      model: modelMatch ? modelMatch[1].trim() : null,
      effort: effortMatch ? effortMatch[1].trim().toLowerCase() : null,
    };
  } catch {
    return { model: null, effort: null };
  }
}

function readClaudeSettingsModel(env) {
  const settings = readJsonSafe(path.join(getClaudeHome(env), "settings.json"));
  const model = typeof settings?.model === "string" && settings.model.trim() ? settings.model.trim() : null;
  return { model };
}

function normalizeEffortList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const val =
      typeof item === "string"
        ? item
        : item && typeof item === "object"
          ? item.effort || item.reasoningEffort || item.id
          : null;
    if (typeof val === "string" && val.trim()) {
      const lower = val.trim().toLowerCase();
      if (!out.includes(lower)) out.push(lower);
    }
  }
  return out;
}

function mergeAllEfforts(effortsByModel, fallback) {
  const seen = new Set();
  const out = [];
  for (const list of Object.values(effortsByModel || {})) {
    for (const e of list || []) {
      if (!seen.has(e)) {
        seen.add(e);
        out.push(e);
      }
    }
  }
  if (out.length === 0) return [...fallback];
  return out;
}

function parseCodexModelsCache(raw) {
  if (!raw || !Array.isArray(raw.models) || raw.models.length === 0) return null;
  const visible = [];
  const effortsByModel = {};
  const defaultEffortByModel = {};
  let explicitDefault = null;

  for (const entry of raw.models) {
    if (!entry || typeof entry !== "object") continue;
    const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
    if (!slug) continue;
    const efforts = normalizeEffortList(entry.supported_reasoning_levels);
    if (efforts.length > 0) effortsByModel[slug] = efforts;
    if (typeof entry.default_reasoning_level === "string" && entry.default_reasoning_level.trim()) {
      defaultEffortByModel[slug] = entry.default_reasoning_level.trim().toLowerCase();
    }
    const visibility = typeof entry.visibility === "string" ? entry.visibility.toLowerCase() : "list";
    if (visibility === "hide" || visibility === "hidden") continue;
    const priority = typeof entry.priority === "number" && Number.isFinite(entry.priority) ? entry.priority : 9999;
    visible.push({ slug, priority, isDefault: Boolean(entry.is_default || entry.isDefault) });
  }

  if (visible.length === 0) return null;
  visible.sort((a, b) => a.priority - b.priority);
  for (const v of visible) {
    if (v.isDefault) {
      explicitDefault = v.slug;
      break;
    }
  }
  const models = dedupeStrings(visible.map((v) => v.slug));
  const defaultModel = explicitDefault || models[0] || null;
  return {
    source: "codex-cache",
    fetchedAt: parseTimestamp(raw.fetched_at),
    defaultModel,
    models,
    effortsByModel,
    defaultEffortByModel,
    allEfforts: mergeAllEfforts(effortsByModel, FALLBACK_EFFORTS.codex),
  };
}

function parseCodexRpcSnapshot(raw) {
  if (!raw || !Array.isArray(raw.models) || raw.models.length === 0) return null;
  const models = dedupeStrings(raw.models);
  if (models.length === 0) return null;
  const effortsByModel = {};
  if (raw.effortsByModel && typeof raw.effortsByModel === "object") {
    for (const [k, v] of Object.entries(raw.effortsByModel)) {
      const norm = normalizeEffortList(v);
      if (norm.length > 0) effortsByModel[k] = norm;
    }
  }
  const defaultEffortByModel =
    raw.defaultEffortByModel && typeof raw.defaultEffortByModel === "object"
      ? { ...raw.defaultEffortByModel }
      : {};
  const defaultModel =
    typeof raw.defaultModel === "string" && raw.defaultModel.trim() ? raw.defaultModel.trim() : models[0];
  return {
    source: raw.source || "codex-rpc",
    fetchedAt: parseTimestamp(raw.fetchedAt),
    defaultModel,
    models,
    effortsByModel,
    defaultEffortByModel,
    allEfforts: mergeAllEfforts(effortsByModel, FALLBACK_EFFORTS.codex),
  };
}

function readRouterCatalogSnapshot(env) {
  return readJsonSafe(getCatalogCachePath(env));
}

export function discoverCodexCatalog({ env = process.env } = {}) {
  const cliConfig = readCodexConfigModel(env);
  const cachePath = path.join(getCodexHome(env), "models_cache.json");
  const fromCodexCache = parseCodexModelsCache(readJsonSafe(cachePath));

  const snapshot = readRouterCatalogSnapshot(env);
  const fromRpc = parseCodexRpcSnapshot(snapshot?.codex);

  let chosen = null;
  if (fromCodexCache && fromRpc) {
    chosen = fromRpc.fetchedAt > fromCodexCache.fetchedAt ? fromRpc : fromCodexCache;
  } else {
    chosen = fromCodexCache || fromRpc;
  }

  if (chosen) {
    return {
      ...chosen,
      cliConfiguredModel: cliConfig.model,
      cliConfiguredEffort: cliConfig.effort,
    };
  }

  return {
    source: "fallback",
    fetchedAt: 0,
    // Null when no live upstream cache exists: lets Codex CLI choose its own
    // built-in default instead of pinning a potentially retired fallback slug.
    defaultModel: null,
    models: [...FALLBACK_MODELS.codex],
    effortsByModel: {},
    defaultEffortByModel: {},
    allEfforts: [...FALLBACK_EFFORTS.codex],
    cliConfiguredModel: cliConfig.model,
    cliConfiguredEffort: cliConfig.effort,
  };
}

function parseClaudeCatalogFile(raw, mtimeMs = 0) {
  const entries = raw?.catalog?.config?.models;
  if (!Array.isArray(entries) || entries.length === 0) return null;

  const mainModels = [];
  const quickModels = [];
  const allModels = [];
  const effortsByModel = {};
  const defaultEffortByModel = {};

  for (const m of entries) {
    if (!m || typeof m !== "object") continue;
    const id = typeof m.id === "string" ? m.id.trim() : "";
    if (!id) continue;
    allModels.push(id);
    if (m.section === "main") mainModels.push(id);
    if (m.quick_select === true) quickModels.push(id);

    const runtimeEfforts = normalizeEffortList(m.runtime?.effort_levels);
    const thinkingEfforts = normalizeEffortList(m.thinking?.effort_options);
    const efforts = runtimeEfforts.length > 0 ? runtimeEfforts : thinkingEfforts;
    if (efforts.length > 0) effortsByModel[id] = efforts;

    const defEff = m.runtime?.default_effort;
    if (typeof defEff === "string" && defEff.trim()) {
      defaultEffortByModel[id] = defEff.trim().toLowerCase();
    }
  }

  const models = dedupeStrings(
    mainModels.length > 0 ? mainModels : quickModels.length > 0 ? quickModels : allModels
  );
  if (models.length === 0) return null;

  return {
    source: "claude-cache",
    fetchedAt: parseTimestamp(raw.fetchedAt) || mtimeMs,
    defaultModel: models[0],
    models,
    effortsByModel,
    defaultEffortByModel,
    allEfforts: mergeAllEfforts(effortsByModel, FALLBACK_EFFORTS.claude),
  };
}

export function discoverClaudeCatalog({ env = process.env } = {}) {
  const cliConfig = readClaudeSettingsModel(env);
  const catalogDir = path.join(getClaudeHome(env), "cache", "model-catalog");
  let best = null;

  try {
    const names = fs.readdirSync(catalogDir);
    for (const name of names) {
      if (!name.endsWith("-cc.json") || name.endsWith(".badges.json")) continue;
      const fullPath = path.join(catalogDir, name);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(fullPath).mtimeMs;
      } catch {
        // ignore
      }
      const parsed = parseClaudeCatalogFile(readJsonSafe(fullPath), mtimeMs);
      if (!parsed) continue;
      if (!best || parsed.fetchedAt > best.fetchedAt) {
        best = parsed;
      }
    }
  } catch {
    // directory absent or unreadable
  }

  if (best) {
    return {
      ...best,
      cliConfiguredModel: cliConfig.model,
    };
  }

  return {
    source: "fallback",
    fetchedAt: 0,
    // Official Claude CLI rolling alias: always tracks latest Opus even when no
    // local model-catalog cache exists yet.
    defaultModel: "opus",
    models: [...FALLBACK_MODELS.claude],
    effortsByModel: {},
    defaultEffortByModel: {},
    allEfforts: [...FALLBACK_EFFORTS.claude],
    cliConfiguredModel: cliConfig.model,
  };
}

export function discoverCatalog({ env = process.env } = {}) {
  return {
    codex: discoverCodexCatalog({ env }),
    claude: discoverClaudeCatalog({ env }),
  };
}

export function resolveTargetModel(target, configuredModel, catalog) {
  const info = catalog?.[target];
  if (isAutoModel(configuredModel) || !configuredModel) {
    return {
      configured: AUTO_MODEL,
      resolved: info?.defaultModel || null,
      isAuto: true,
      source: info?.source || "fallback",
    };
  }
  const pinned = String(configuredModel).trim();
  return {
    configured: pinned,
    resolved: pinned,
    isAuto: false,
    source: "pinned",
  };
}

export function getSelectableModels(target, state, catalog, { max = MAX_PICKER_MODELS } = {}) {
  const discovered = catalog?.[target]?.models || FALLBACK_MODELS[target] || [];
  const custom = state?.customModels?.[target] || [];
  const current = state?.[target]?.model;
  const trimmedDiscovered = max > 0 ? discovered.slice(0, max) : discovered;
  const combined = [AUTO_MODEL, ...trimmedDiscovered, ...custom];
  if (typeof current === "string" && current.trim()) {
    combined.push(current.trim());
  }
  return dedupeStrings(combined);
}

export function getEffortOptions(target, configuredModel, catalog) {
  const info = catalog?.[target];
  const { resolved } = resolveTargetModel(target, configuredModel, catalog);
  if (resolved && info?.effortsByModel?.[resolved]?.length > 0) {
    return [...info.effortsByModel[resolved]];
  }
  if (info?.allEfforts?.length > 0) {
    return [...info.allEfforts];
  }
  return [...(FALLBACK_EFFORTS[target] || [])];
}

export function getAllowedEfforts(target, catalog) {
  const base = FALLBACK_EFFORTS[target] || [];
  const live = catalog?.[target]?.allEfforts || [];
  return dedupeStrings([...base, ...live]);
}

function parseRpcModelListItems(items) {
  const visible = [];
  const effortsByModel = {};
  const defaultEffortByModel = {};
  let explicitDefault = null;

  for (const item of items || []) {
    if (!item || typeof item !== "object") continue;
    const slug = String(item.model || item.id || item.slug || "").trim();
    if (!slug) continue;
    const efforts = normalizeEffortList(item.supportedReasoningEfforts || item.supported_reasoning_levels);
    if (efforts.length > 0) effortsByModel[slug] = efforts;
    const defEff = item.defaultReasoningEffort || item.default_reasoning_level;
    if (typeof defEff === "string" && defEff.trim()) {
      defaultEffortByModel[slug] = defEff.trim().toLowerCase();
    }
    if (item.hidden === true || item.visibility === "hide") continue;
    visible.push(slug);
    if (item.isDefault === true && !explicitDefault) {
      explicitDefault = slug;
    }
  }

  const models = dedupeStrings(visible);
  if (models.length === 0) return null;
  return {
    source: "codex-rpc",
    fetchedAt: Date.now(),
    defaultModel: explicitDefault || models[0],
    models,
    effortsByModel,
    defaultEffortByModel,
    allEfforts: mergeAllEfforts(effortsByModel, FALLBACK_EFFORTS.codex),
  };
}

export function probeCodexAppServerModels({
  bin = "codex",
  providerConfig = {},
  env = process.env,
  spawnImpl = spawn,
  timeoutMs = 8_000,
} = {}) {
  const extraArgs = Array.isArray(providerConfig?.extraArgs) ? providerConfig.extraArgs : [];
  const args = ["app-server", "--stdio", ...extraArgs];

  return new Promise((resolve, reject) => {
    const child = spawnImpl(bin, args, {
      env: { ...env, AGENT_ROUTER_DEPTH: String(Number(env?.AGENT_ROUTER_DEPTH || 0) + 1) },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let settled = false;
    let nextId = 1;
    let buf = "";
    const pending = new Map();

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const { reject: rej } of pending.values()) {
        rej(err || new Error("probe aborted"));
      }
      pending.clear();
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(new Error(`[agent-router] codex app-server model/list timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const sendRequest = (method, params) =>
      new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    child.stdout?.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line || !line.startsWith("{")) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const waiter = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) {
            waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            waiter.resolve(msg.result);
          }
        }
      }
    });

    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (!settled) {
        finish(new Error(`codex app-server exited before model/list completed (code ${code})`));
      }
    });

    (async () => {
      try {
        await sendRequest("initialize", {
          clientInfo: { name: "agent-router", version: VERSION },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`);

        const allItems = [];
        let cursor = null;
        for (let page = 0; page < 10; page += 1) {
          const params = cursor ? { cursor } : {};
          const res = await sendRequest("model/list", params);
          const data = Array.isArray(res?.data) ? res.data : Array.isArray(res?.models) ? res.models : [];
          allItems.push(...data);
          cursor = typeof res?.nextCursor === "string" && res.nextCursor ? res.nextCursor : null;
          if (!cursor) break;
        }

        const parsed = parseRpcModelListItems(allItems);
        if (!parsed) {
          finish(new Error("codex app-server model/list returned no visible models"));
          return;
        }
        finish(null, parsed);
      } catch (err) {
        finish(err);
      }
    })();
  });
}

export async function syncCatalog({
  env = process.env,
  probeCodex = true,
  codexBin = "codex",
  codexProviderConfig = {},
  spawnImpl = spawn,
  timeoutMs = 8_000,
} = {}) {
  let codexProbed = null;
  let probeError = null;

  if (probeCodex) {
    try {
      codexProbed = await probeCodexAppServerModels({
        bin: codexBin,
        providerConfig: codexProviderConfig,
        env,
        spawnImpl,
        timeoutMs,
      });
    } catch (err) {
      probeError = err?.message || String(err);
    }
  }

  if (codexProbed) {
    const cachePath = getCatalogCachePath(env);
    const existing = readJsonSafe(cachePath) || {};
    atomicWriteJsonFile(cachePath, {
      ...existing,
      updatedAt: new Date().toISOString(),
      codex: codexProbed,
    });
  }

  const catalog = discoverCatalog({ env });
  return {
    catalog,
    probedCodex: Boolean(codexProbed),
    probeError,
    syncedAt: new Date().toISOString(),
  };
}
