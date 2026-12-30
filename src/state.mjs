import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AUTO_MODEL,
  FALLBACK_EFFORTS,
  FALLBACK_MODELS,
  discoverCatalog,
  getAllowedEfforts,
  getSelectableModels,
  isAutoModel,
} from "./catalog.mjs";

export { AUTO_MODEL };

export const VALID_MODES = ["off", "codex", "claude", "codex+claude"];
export const VALID_TARGETS = ["codex", "claude"];
export const VALID_HOSTS = ["agy", "claude", "codex"];
export const VALID_POLICIES = ["execute", "always"];
export const DEFAULT_POLICY = "execute";
export const CURRENT_SCHEMA_REVISION = 2;
export const DEFAULT_AUTO_UPDATE_INTERVAL_HOURS = 6;

const LEGACY_V20_CODEX_DEFAULT = "gpt-6.2-sol";
const LEGACY_V20_CLAUDE_DEFAULT = "claude-opus-5-5";
const LEGACY_V20_CODEX_CATALOG = new Set(["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol"]);
const LEGACY_V20_CLAUDE_CATALOG = new Set(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1"]);

export function normalizePolicy(value) {
  const s = String(value ?? "").trim().toLowerCase();
  if (s === "execute" || s === "exec") return "execute";
  if (s === "always" || s === "all") return "always";
  return null;
}

export const EFFORT_OPTIONS = {
  codex: [...FALLBACK_EFFORTS.codex],
  claude: [...FALLBACK_EFFORTS.claude],
};

export const DEFAULT_CATALOG = {
  codexModels: [AUTO_MODEL, ...FALLBACK_MODELS.codex],
  claudeModels: [AUTO_MODEL, ...FALLBACK_MODELS.claude],
};

const MAX_CONVERSATIONS = 200;

export function createDefaultState(
  now = new Date().toISOString(),
  { env = process.env, catalog = null } = {}
) {
  const live = catalog || discoverCatalog({ env });
  const base = {
    version: 2,
    schemaRevision: CURRENT_SCHEMA_REVISION,
    mode: "off",
    policy: DEFAULT_POLICY,
    scope: "global",
    updatedAt: now,
    codex: {
      model: AUTO_MODEL,
      effort: "xhigh",
      fast: false,
    },
    claude: {
      model: AUTO_MODEL,
      effort: "high",
      fast: false,
    },
    customModels: {
      codex: [],
      claude: [],
    },
    catalog: {
      codexModels: [],
      claudeModels: [],
    },
    autoUpdate: {
      enabled: true,
      intervalHours: DEFAULT_AUTO_UPDATE_INTERVAL_HOURS,
    },
    providers: {
      codex: {
        bin: "codex",
        transport: "app-server",
        sandbox: "workspace-write",
        extraArgs: [],
      },
      claude: {
        bin: "claude",
        fastArgs: ["--settings", '{"fastMode":true}'],
        extraArgs: [],
      },
    },
    workspaces: {},
    conversations: {},
  };
  base.catalog = {
    codexModels: getSelectableModels("codex", base, live),
    claudeModels: getSelectableModels("claude", base, live),
  };
  return base;
}

export function getRouterHome(env = process.env) {
  if (env.AGENT_ROUTER_HOME && env.AGENT_ROUTER_HOME.trim()) {
    return path.resolve(env.AGENT_ROUTER_HOME.trim());
  }
  const home =
    env.HOME && String(env.HOME).trim()
      ? path.resolve(String(env.HOME).trim())
      : os.homedir();
  return path.join(home, ".agent-router");
}

export function getStatePath(env = process.env) {
  return path.join(getRouterHome(env), "state.json");
}

export function getRuntimeDir(env = process.env) {
  return path.join(getRouterHome(env), "runtime");
}

export function getBackupDir(env = process.env) {
  return path.join(getRouterHome(env), "backups");
}

export function getBinDir(env = process.env) {
  return path.join(getRouterHome(env), "bin");
}

export function normalizeCwd(cwd) {
  return path.resolve(cwd || process.cwd());
}

export function normalizeSessionKey(sessionId) {
  if (typeof sessionId !== "string") return null;
  const trimmed = sessionId.trim();
  return trimmed ? trimmed : null;
}

export function extractHostSessionId(payload) {
  if (!payload || typeof payload !== "object") return null;
  const direct =
    payload.conversationId ||
    payload.conversation_id ||
    payload.session_id ||
    payload.sessionId ||
    payload.thread_id ||
    payload.threadId;
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim();
  }
  const transcript = payload.transcript_path || payload.transcriptPath;
  if (typeof transcript === "string") {
    const m = transcript.match(/\/brain\/([^/]+)\//);
    if (m) return m[1];
  }
  return null;
}

export function extractHostCwd(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.cwd === "string" && payload.cwd.trim()) {
    return payload.cwd.trim();
  }
  if (typeof payload.workspace?.current_dir === "string" && payload.workspace.current_dir.trim()) {
    return payload.workspace.current_dir.trim();
  }
  if (typeof payload.workspace?.project_dir === "string" && payload.workspace.project_dir.trim()) {
    return payload.workspace.project_dir.trim();
  }
  if (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === "string") {
    return payload.workspacePaths[0];
  }
  return null;
}

export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = Math.random().toString(36).slice(2, 10);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  const payload = JSON.stringify(data, null, 2) + "\n";
  try {
    fs.writeFileSync(tmpPath, payload, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

function uniqueStrings(list, fallback = []) {
  if (!Array.isArray(list) || list.length === 0) {
    return [...fallback];
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim() && !seen.has(item.trim())) {
      seen.add(item.trim());
      out.push(item.trim());
    }
  }
  return out.length > 0 ? out : [...fallback];
}

function normalizeModelValue(rawModel, fallback) {
  if (typeof rawModel !== "string" || !rawModel.trim()) return fallback;
  const trimmed = rawModel.trim();
  return isAutoModel(trimmed) ? AUTO_MODEL : trimmed;
}

function normalizeProviderOverride(raw, target, allowedEfforts) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.model === "string" && raw.model.trim()) {
    out.model = normalizeModelValue(raw.model, AUTO_MODEL);
  }
  if (typeof raw.effort === "string" && allowedEfforts.includes(raw.effort.trim().toLowerCase())) {
    out.effort = raw.effort.trim().toLowerCase();
  }
  if (typeof raw.fast === "boolean") {
    out.fast = raw.fast;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeWorkspaces(rawWorkspaces) {
  if (!rawWorkspaces || typeof rawWorkspaces !== "object" || Array.isArray(rawWorkspaces)) {
    return {};
  }
  const out = {};
  for (const [key, entry] of Object.entries(rawWorkspaces)) {
    if (!entry || typeof entry !== "object") continue;
    const mode = VALID_MODES.includes(entry.mode) ? entry.mode : null;
    const sessions = entry.sessions && typeof entry.sessions === "object" ? entry.sessions : {};
    out[key] = {
      mode,
      sessions: {
        codex: typeof sessions.codex === "string" && sessions.codex ? sessions.codex : null,
        claude: typeof sessions.claude === "string" && sessions.claude ? sessions.claude : null,
      },
    };
  }
  return out;
}

function normalizeConversations(rawConversations, allowedEffortsByTarget) {
  if (!rawConversations || typeof rawConversations !== "object" || Array.isArray(rawConversations)) {
    return {};
  }
  const entries = [];
  for (const [key, entry] of Object.entries(rawConversations)) {
    const cleanKey = normalizeSessionKey(key);
    if (!cleanKey || !entry || typeof entry !== "object") continue;
    const mode = VALID_MODES.includes(entry.mode) ? entry.mode : null;
    const policy = normalizePolicy(entry.policy);
    const codex = normalizeProviderOverride(entry.codex, "codex", allowedEffortsByTarget.codex);
    const claude = normalizeProviderOverride(entry.claude, "claude", allowedEffortsByTarget.claude);
    const sessions = entry.sessions && typeof entry.sessions === "object" ? entry.sessions : {};
    const normSessions = {
      codex: typeof sessions.codex === "string" && sessions.codex ? sessions.codex : null,
      claude: typeof sessions.claude === "string" && sessions.claude ? sessions.claude : null,
    };
    const updatedAt =
      typeof entry.updatedAt === "string" && entry.updatedAt
        ? entry.updatedAt
        : new Date(0).toISOString();

    if (mode !== null || policy !== null || codex || claude || normSessions.codex || normSessions.claude) {
      entries.push([
        cleanKey,
        {
          mode,
          policy,
          codex,
          claude,
          sessions: normSessions,
          updatedAt,
        },
      ]);
    }
  }

  if (entries.length > MAX_CONVERSATIONS) {
    entries.sort((a, b) => String(b[1].updatedAt).localeCompare(String(a[1].updatedAt)));
    entries.length = MAX_CONVERSATIONS;
  }

  return Object.fromEntries(entries);
}

function normalizeAutoUpdate(rawAutoUpdate, defaults) {
  const src =
    rawAutoUpdate && typeof rawAutoUpdate === "object" && !Array.isArray(rawAutoUpdate)
      ? rawAutoUpdate
      : {};
  const enabled = typeof src.enabled === "boolean" ? src.enabled : defaults.autoUpdate.enabled;
  const intervalHours =
    typeof src.intervalHours === "number" &&
    Number.isFinite(src.intervalHours) &&
    src.intervalHours > 0
      ? src.intervalHours
      : defaults.autoUpdate.intervalHours;
  return { enabled, intervalHours };
}

export function normalizeState(raw, { env = process.env, catalog = null } = {}) {
  const live = catalog || discoverCatalog({ env });
  const defaults = createDefaultState(undefined, { env, catalog: live });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaults;
  }

  const allowedEffortsByTarget = {
    codex: getAllowedEfforts("codex", live),
    claude: getAllowedEfforts("claude", live),
  };

  const codexRaw = raw.codex && typeof raw.codex === "object" ? raw.codex : {};
  const claudeRaw = raw.claude && typeof raw.claude === "object" ? raw.claude : {};
  const catalogRaw = raw.catalog && typeof raw.catalog === "object" ? raw.catalog : {};
  const customRaw = raw.customModels && typeof raw.customModels === "object" ? raw.customModels : {};
  const providersRaw = raw.providers && typeof raw.providers === "object" ? raw.providers : {};
  const codexProvider = providersRaw.codex && typeof providersRaw.codex === "object" ? providersRaw.codex : {};
  const claudeProvider = providersRaw.claude && typeof providersRaw.claude === "object" ? providersRaw.claude : {};

  // One-time seamless upgrade from v2.0.0 states that stored hardcoded default
  // models (`gpt-6.2-sol`, `claude-opus-5-5`) and frozen default catalogs.
  // Once saved at schemaRevision >= 2, explicit pins to those models are kept.
  const isLegacyV20 = !(typeof raw.schemaRevision === "number" && raw.schemaRevision >= CURRENT_SCHEMA_REVISION);

  let codexModel = normalizeModelValue(codexRaw.model, defaults.codex.model);
  let claudeModel = normalizeModelValue(claudeRaw.model, defaults.claude.model);

  let customCodex = uniqueStrings(customRaw.codex, []).filter((m) => !isAutoModel(m));
  let customClaude = uniqueStrings(customRaw.claude, []).filter((m) => !isAutoModel(m));

  if (isLegacyV20) {
    if (codexModel === LEGACY_V20_CODEX_DEFAULT) codexModel = AUTO_MODEL;
    if (claudeModel === LEGACY_V20_CLAUDE_DEFAULT) claudeModel = AUTO_MODEL;

    const legacyExtraCodex = uniqueStrings(catalogRaw.codexModels, []).filter(
      (m) => !isAutoModel(m) && !LEGACY_V20_CODEX_CATALOG.has(m)
    );
    const legacyExtraClaude = uniqueStrings(catalogRaw.claudeModels, []).filter(
      (m) => !isAutoModel(m) && !LEGACY_V20_CLAUDE_CATALOG.has(m)
    );
    customCodex = uniqueStrings([...customCodex, ...legacyExtraCodex], []);
    customClaude = uniqueStrings([...customClaude, ...legacyExtraClaude], []);
  }

  const codexEffort =
    typeof codexRaw.effort === "string" &&
    allowedEffortsByTarget.codex.includes(codexRaw.effort.trim().toLowerCase())
      ? codexRaw.effort.trim().toLowerCase()
      : defaults.codex.effort;
  const claudeEffort =
    typeof claudeRaw.effort === "string" &&
    allowedEffortsByTarget.claude.includes(claudeRaw.effort.trim().toLowerCase())
      ? claudeRaw.effort.trim().toLowerCase()
      : defaults.claude.effort;

  const state = {
    version: 2,
    schemaRevision: CURRENT_SCHEMA_REVISION,
    mode: VALID_MODES.includes(raw.mode) ? raw.mode : defaults.mode,
    policy: normalizePolicy(raw.policy) || defaults.policy,
    scope: raw.scope === "workspace" ? "workspace" : "global",
    updatedAt: typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : defaults.updatedAt,
    codex: {
      model: codexModel,
      effort: codexEffort,
      fast: typeof codexRaw.fast === "boolean" ? codexRaw.fast : defaults.codex.fast,
    },
    claude: {
      model: claudeModel,
      effort: claudeEffort,
      fast: typeof claudeRaw.fast === "boolean" ? claudeRaw.fast : defaults.claude.fast,
    },
    customModels: {
      codex: customCodex,
      claude: customClaude,
    },
    catalog: {
      codexModels: [],
      claudeModels: [],
    },
    autoUpdate: normalizeAutoUpdate(raw.autoUpdate, defaults),
    providers: {
      codex: {
        bin: typeof codexProvider.bin === "string" && codexProvider.bin.trim()
          ? codexProvider.bin.trim()
          : defaults.providers.codex.bin,
        transport: codexProvider.transport === "exec" ? "exec" : defaults.providers.codex.transport,
        sandbox: typeof codexProvider.sandbox === "string" && codexProvider.sandbox.trim()
          ? codexProvider.sandbox.trim()
          : defaults.providers.codex.sandbox,
        extraArgs: Array.isArray(codexProvider.extraArgs)
          ? codexProvider.extraArgs.filter((v) => typeof v === "string")
          : [],
      },
      claude: {
        bin: typeof claudeProvider.bin === "string" && claudeProvider.bin.trim()
          ? claudeProvider.bin.trim()
          : defaults.providers.claude.bin,
        fastArgs: Array.isArray(claudeProvider.fastArgs)
          ? (() => {
              const filtered = claudeProvider.fastArgs.filter((v) => typeof v === "string");
              if (filtered.length === 1 && filtered[0] === "--fast") {
                return [...defaults.providers.claude.fastArgs];
              }
              return filtered;
            })()
          : [...defaults.providers.claude.fastArgs],
        extraArgs: Array.isArray(claudeProvider.extraArgs)
          ? claudeProvider.extraArgs.filter((v) => typeof v === "string")
          : [],
      },
    },
    workspaces: normalizeWorkspaces(raw.workspaces),
    conversations: normalizeConversations(raw.conversations, allowedEffortsByTarget),
  };

  state.catalog = {
    codexModels: getSelectableModels("codex", state, live),
    claudeModels: getSelectableModels("claude", state, live),
  };

  return state;
}

// Create `filePath` with `data` only if it does not exist yet (never clobbers a
// file another process created in the meantime).
function createJsonIfMissing(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = Math.random().toString(36).slice(2, 10);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  try {
    fs.linkSync(tmpPath, filePath);
  } catch (err) {
    if (!err || err.code !== "EEXIST") throw err;
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
  }
}

// A state.json that is not valid JSON is copied to
// backups/state.corrupt.<ts>.json before it is replaced, so a hand edit gone
// wrong is never silently thrown away. Only invoked inside the state lock when
// a write is about to happen; if the backup fails, throws to abort the write.
function quarantineCorruptState(statePath, content, err, env) {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = getBackupDir(env);
  let backupPath = path.join(backupDir, `state.corrupt.${ts}.json`);
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    if (fs.existsSync(backupPath)) {
      backupPath = path.join(backupDir, `state.corrupt.${ts}.${process.pid}.json`);
    }
    fs.writeFileSync(backupPath, content, "utf8");
    process.stderr.write(
      `[agent-router] warning: ${statePath} is not valid JSON (${err?.message || err}); ` +
        `backed it up to ${backupPath} and reset to defaults.\n`
    );
  } catch (backupErr) {
    throw new Error(
      `[agent-router] ${statePath} is not valid JSON and could not be backed up (${backupErr?.message || backupErr}); aborting write to preserve original file.`
    );
  }
}

export function loadState({ env = process.env, createIfMissing = true, repairCorrupt = false, catalog = null } = {}) {
  const statePath = getStatePath(env);
  let content;
  try {
    content = fs.readFileSync(statePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      const initial = createDefaultState(undefined, { env, catalog });
      if (createIfMissing) {
        try {
          createJsonIfMissing(statePath, initial);
        } catch {
          // ignore write failure in read-only environments
        }
      }
      return initial;
    }
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    if (repairCorrupt) {
      quarantineCorruptState(statePath, content, err, env);
    } else {
      process.stderr.write(
        `[agent-router] warning: ${statePath} is not valid JSON (${err?.message || err}); using defaults without modifying file.\n`
      );
    }
    return createDefaultState(undefined, { env, catalog });
  }
  return normalizeState(parsed, { env, catalog });
}

export function saveState(state, { env = process.env, catalog = null } = {}) {
  const normalized = normalizeState(
    {
      ...state,
      schemaRevision: CURRENT_SCHEMA_REVISION,
      updatedAt: new Date().toISOString(),
    },
    { env, catalog }
  );
  atomicWriteJson(getStatePath(env), normalized);
  return normalized;
}

export const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 8_000;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, ms);
}

export function getLockPath(env = process.env) {
  return `${getStatePath(env)}.lock`;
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

function tryReclaimStaleLock(lockPath) {
  const stat = fs.statSync(lockPath);
  if (Date.now() - stat.mtimeMs <= LOCK_STALE_MS) return false;
  try {
    const content = fs.readFileSync(lockPath, "utf8").trim();
    const pid = Number(content.split(/\s+/)[0]);
    if (isPidAlive(pid)) return false;
  } catch {
    // unreadable or vanished; fall through to atomic claim
  }
  const claimPath = `${lockPath}.stale.${process.pid}.${Date.now()}`;
  try {
    fs.renameSync(lockPath, claimPath);
  } catch {
    return false;
  }
  try {
    fs.unlinkSync(claimPath);
  } catch {
    // ignore cleanup failure
  }
  return true;
}

// Cross-process mutex around read-modify-write of state.json: an O_EXCL lock
// file, retried with a short sleep; a lock older than LOCK_STALE_MS whose
// holder PID is gone is atomically claimed via rename before unlink.
export function withStateLock(fn, { env = process.env, timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  const lockPath = getLockPath(env);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, "wx");
      break;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
    }
    try {
      if (tryReclaimStaleLock(lockPath)) {
        continue;
      }
    } catch {
      // lock vanished between open and stat: retry immediately
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `[agent-router] Timed out waiting for state lock ${lockPath}. ` +
          `If no other agent-router process is running, delete that file.`
      );
    }
    sleepSync(5 + Math.floor(Math.random() * 15));
  }
  try {
    try {
      fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
    } catch {
      // the lock is held by the file's existence; its content is informational
    }
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

// The mutator may throw: nothing is written in that case.
export function updateState(mutator, { env = process.env } = {}) {
  return withStateLock(() => {
    const current = loadState({ env, createIfMissing: false, repairCorrupt: true });
    const next = mutator(structuredClone(current)) || current;
    return saveState(next, { env });
  }, { env });
}

export function ensureWorkspaceEntry(state, cwd) {
  const key = normalizeCwd(cwd);
  if (!state.workspaces || typeof state.workspaces !== "object") {
    state.workspaces = {};
  }
  if (!state.workspaces[key]) {
    state.workspaces[key] = {
      mode: null,
      sessions: { codex: null, claude: null },
    };
  }
  if (!state.workspaces[key].sessions) {
    state.workspaces[key].sessions = { codex: null, claude: null };
  }
  return { key, entry: state.workspaces[key] };
}

export function ensureConversationEntry(state, sessionId) {
  const key = normalizeSessionKey(sessionId);
  if (!key) throw new Error("Session ID cannot be empty.");
  if (!state.conversations || typeof state.conversations !== "object") {
    state.conversations = {};
  }
  if (!state.conversations[key]) {
    state.conversations[key] = {
      mode: null,
      policy: null,
      codex: null,
      claude: null,
      sessions: { codex: null, claude: null },
      updatedAt: new Date().toISOString(),
    };
  }
  if (!state.conversations[key].sessions) {
    state.conversations[key].sessions = { codex: null, claude: null };
  }
  state.conversations[key].updatedAt = new Date().toISOString();
  return { key, entry: state.conversations[key] };
}

// Resolve what applies to one host conversation.
//
// Two things are deliberately kept apart:
//   - hostSessionId: WHO is asking (the host conversation). Whenever the host
//     gave us a trusted id it is returned, whatever the config source is, so
//     delegated threads can always be keyed per conversation.
//   - scope: WHERE the mode came from (session | workspace | global).
// Provider settings layer field by field: a conversation override only holds
// the fields it changed; every other field keeps following the global value.
export function resolveEffectiveConfig(state, { sessionId = null, cwd = process.cwd() } = {}) {
  const sKey = normalizeSessionKey(sessionId);
  const conv = sKey ? state?.conversations?.[sKey] || null : null;
  const wsKey = normalizeCwd(cwd);
  const ws = state?.workspaces?.[wsKey] || null;

  let mode = VALID_MODES.includes(state?.mode) ? state.mode : "off";
  let scope = "global";
  let sessionKey = null;
  let workspaceKey = null;

  if (conv && conv.mode && VALID_MODES.includes(conv.mode)) {
    mode = conv.mode;
    scope = "session";
    sessionKey = sKey;
  } else if (ws && ws.mode && VALID_MODES.includes(ws.mode)) {
    mode = ws.mode;
    scope = "workspace";
    workspaceKey = wsKey;
  }

  const policy = normalizePolicy(conv?.policy) || normalizePolicy(state?.policy) || DEFAULT_POLICY;

  const codex = {
    ...state.codex,
    ...(conv?.codex || {}),
  };
  const claude = {
    ...state.claude,
    ...(conv?.claude || {}),
  };

  return {
    mode,
    policy,
    scope,
    hostSessionId: sKey,
    sessionKey,
    workspaceKey,
    codex,
    claude,
  };
}

export function resolveEffectiveMode(state, cwd = process.cwd(), sessionId = null) {
  const resolved = resolveEffectiveConfig(state, { cwd, sessionId });
  return {
    mode: resolved.mode,
    scope: resolved.scope,
    workspaceKey: resolved.workspaceKey,
    ...(resolved.sessionKey ? { sessionKey: resolved.sessionKey } : {}),
  };
}

// Does this conversation carry any route override (mode or provider fields)?
export function getSessionOverride(state, sessionId) {
  const sKey = normalizeSessionKey(sessionId);
  const conv = sKey ? state?.conversations?.[sKey] : null;
  if (!conv) return null;
  const has =
    (conv.mode && VALID_MODES.includes(conv.mode)) ||
    Boolean(normalizePolicy(conv.policy)) ||
    (conv.codex && Object.keys(conv.codex).length > 0) ||
    (conv.claude && Object.keys(conv.claude).length > 0);
  if (!has) return null;
  return {
    mode: conv.mode || null,
    policy: normalizePolicy(conv.policy),
    codex: conv.codex ? { ...conv.codex } : null,
    claude: conv.claude ? { ...conv.claude } : null,
  };
}

export function getWorkspaceOverride(state, cwd = process.cwd()) {
  const ws = state?.workspaces?.[normalizeCwd(cwd)];
  return ws && ws.mode && VALID_MODES.includes(ws.mode) ? ws.mode : null;
}

// Validate a provider patch without touching any state. Returns only the
// fields that were given, normalized; throws on the first invalid one.
export function normalizeProviderPatch(target, patch = {}, { env = process.env, catalog = null } = {}) {
  if (!VALID_TARGETS.includes(target)) {
    throw new Error(`Invalid target "${target}". Expected one of: ${VALID_TARGETS.join(", ")}`);
  }
  const out = {};
  if (!patch || typeof patch !== "object") return out;
  if (patch.model !== undefined) {
    const raw = String(patch.model).trim();
    if (!raw) {
      throw new Error("Model ID cannot be empty.");
    }
    out.model = isAutoModel(raw) ? AUTO_MODEL : raw;
  }
  if (patch.effort !== undefined) {
    const effort = String(patch.effort).trim().toLowerCase();
    const live = catalog || discoverCatalog({ env });
    const allowed = getAllowedEfforts(target, live);
    if (!allowed.includes(effort)) {
      throw new Error(
        `Invalid effort "${effort}" for ${target}. Expected one of: ${allowed.join(", ")}`
      );
    }
    out.effort = effort;
  }
  if (patch.fast !== undefined) {
    if (typeof patch.fast !== "boolean") {
      throw new Error(`Invalid fast value "${patch.fast}" for ${target}. Expected on|off.`);
    }
    out.fast = patch.fast;
  }
  return out;
}

function addToCustomModels(state, target, model, live) {
  if (!model || isAutoModel(model)) return;
  const discovered = live?.[target]?.models || [];
  if (!state.customModels || typeof state.customModels !== "object") {
    state.customModels = { codex: [], claude: [] };
  }
  if (!Array.isArray(state.customModels[target])) state.customModels[target] = [];
  if (!discovered.includes(model) && !state.customModels[target].includes(model)) {
    state.customModels[target].push(model);
  }
}

// The single write path for route changes. Everything is validated before
// updateState runs, and the whole change lands in one locked transaction:
// either every field is written or none is.
//
//   scope "session":   conversations[sessionId] (provider patches stored as
//                      partial overrides: only the fields given)
//   scope "workspace": workspaces[cwd].mode (no provider overrides here)
//   scope "global":    top-level mode / codex / claude only
export function applyRouteChange(
  { scope, sessionId = null, cwd = process.cwd(), mode, policy, codex, claude } = {},
  { env = process.env, catalog = null } = {}
) {
  if (!["session", "workspace", "global"].includes(scope)) {
    throw new Error(`Invalid scope "${scope}". Expected session, workspace, or global.`);
  }
  const sKey = normalizeSessionKey(sessionId);
  if (scope === "session" && !sKey) {
    throw new Error("Session scope requires a non-empty session ID.");
  }
  if (mode !== undefined && mode !== null && !VALID_MODES.includes(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ${VALID_MODES.join(", ")}`);
  }
  let normalizedPolicy;
  if (policy !== undefined && policy !== null) {
    normalizedPolicy = normalizePolicy(policy);
    if (!normalizedPolicy) {
      throw new Error(`Invalid policy "${policy}". Expected one of: ${VALID_POLICIES.join(", ")}`);
    }
  }
  const live = catalog || discoverCatalog({ env });
  const patches = {
    codex: normalizeProviderPatch("codex", codex || {}, { env, catalog: live }),
    claude: normalizeProviderPatch("claude", claude || {}, { env, catalog: live }),
  };
  const hasPatch = Object.keys(patches.codex).length > 0 || Object.keys(patches.claude).length > 0;
  if (scope === "workspace" && (hasPatch || normalizedPolicy !== undefined)) {
    throw new Error(
      "Workspace scope only overrides the mode; policy/model/effort/fast cannot be set per directory. Use the session or global scope for those."
    );
  }

  return updateState((state) => {
    for (const target of VALID_TARGETS) {
      if (patches[target].model) addToCustomModels(state, target, patches[target].model, live);
    }
    if (scope === "session") {
      const { entry } = ensureConversationEntry(state, sKey);
      if (mode !== undefined) entry.mode = mode;
      if (normalizedPolicy !== undefined) entry.policy = normalizedPolicy;
      for (const target of VALID_TARGETS) {
        if (Object.keys(patches[target]).length > 0) {
          entry[target] = { ...(entry[target] || {}), ...patches[target] };
        }
      }
    } else if (scope === "workspace") {
      const { entry } = ensureWorkspaceEntry(state, cwd);
      if (mode !== undefined) entry.mode = mode;
    } else {
      if (mode !== undefined && mode !== null) state.mode = mode;
      if (normalizedPolicy !== undefined) state.policy = normalizedPolicy;
      for (const target of VALID_TARGETS) {
        if (Object.keys(patches[target]).length > 0) {
          state[target] = { ...state[target], ...patches[target] };
        }
      }
    }
    return state;
  }, { env });
}

export function setAutoUpdateConfig(patch = {}, { env = process.env } = {}) {
  const nextPatch = {};
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") {
      throw new Error(`Invalid autoUpdate.enabled value "${patch.enabled}". Expected true or false.`);
    }
    nextPatch.enabled = patch.enabled;
  }
  if (patch.intervalHours !== undefined) {
    const num = Number(patch.intervalHours);
    if (!Number.isFinite(num) || num <= 0 || num > 720) {
      throw new Error(`Invalid autoUpdate.intervalHours "${patch.intervalHours}". Expected a number between 0 and 720.`);
    }
    nextPatch.intervalHours = num;
  }
  return updateState((state) => {
    state.autoUpdate = {
      ...(state.autoUpdate || { enabled: true, intervalHours: DEFAULT_AUTO_UPDATE_INTERVAL_HOURS }),
      ...nextPatch,
    };
    return state;
  }, { env });
}

export function setMode(
  mode,
  {
    sessionId = null,
    workspace = false,
    cwd = process.cwd(),
    env = process.env,
  } = {}
) {
  if (!VALID_MODES.includes(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ${VALID_MODES.join(", ")}`);
  }
  const sKey = normalizeSessionKey(sessionId);
  const scope = sKey ? "session" : workspace ? "workspace" : "global";
  return applyRouteChange({ scope, sessionId: sKey, cwd, mode }, { env });
}

export function setProviderConfig(target, patch = {}, { sessionId = null, env = process.env } = {}) {
  if (!VALID_TARGETS.includes(target)) {
    throw new Error(`Invalid target "${target}". Expected one of: ${VALID_TARGETS.join(", ")}`);
  }
  const sKey = normalizeSessionKey(sessionId);
  return applyRouteChange(
    { scope: sKey ? "session" : "global", sessionId: sKey, [target]: patch },
    { env }
  );
}

export function setSessionRoute(sessionId, { mode, policy, codex, claude } = {}, { env = process.env } = {}) {
  const sKey = normalizeSessionKey(sessionId);
  if (!sKey) throw new Error("Session ID cannot be empty.");
  return applyRouteChange({ scope: "session", sessionId: sKey, mode, policy, codex, claude }, { env });
}

// Drop this conversation's route override (mode + policy + provider fields) so it
// follows the workspace/global default again. Delegated thread ids are kept:
// they belong to the conversation, not to the override.
export function clearSessionRoute(sessionId, { env = process.env } = {}) {
  const sKey = normalizeSessionKey(sessionId);
  if (!sKey) throw new Error("Session ID cannot be empty.");
  return updateState((state) => {
    const conv = state.conversations?.[sKey];
    if (conv) {
      conv.mode = null;
      conv.policy = null;
      conv.codex = null;
      conv.claude = null;
      conv.updatedAt = new Date().toISOString();
    }
    return state;
  }, { env });
}

export function clearWorkspaceRoute(cwd = process.cwd(), { env = process.env } = {}) {
  const key = normalizeCwd(cwd);
  return updateState((state) => {
    if (state.workspaces?.[key]) state.workspaces[key].mode = null;
    return state;
  }, { env });
}

// Thread to resume for `target`. With a host session id the lookup is strictly
// per conversation: it never falls back to the directory's thread, otherwise a
// second conversation in the same directory would resume the first one's.
export function getSessionId(state, target, cwd = process.cwd(), hostSessionId = null) {
  if (!VALID_TARGETS.includes(target)) return null;
  const sKey = normalizeSessionKey(hostSessionId);
  if (sKey) {
    return state?.conversations?.[sKey]?.sessions?.[target] || null;
  }
  const key = normalizeCwd(cwd);
  return state?.workspaces?.[key]?.sessions?.[target] || null;
}

export function setSessionId(
  target,
  delegatedSessionId,
  { cwd = process.cwd(), hostSessionId = null, env = process.env } = {}
) {
  if (!VALID_TARGETS.includes(target)) {
    throw new Error(`Invalid target "${target}". Expected one of: ${VALID_TARGETS.join(", ")}`);
  }
  const sKey = normalizeSessionKey(hostSessionId);
  return updateState((state) => {
    if (sKey) {
      const { entry } = ensureConversationEntry(state, sKey);
      entry.sessions[target] = delegatedSessionId ? String(delegatedSessionId) : null;
    } else {
      const { entry } = ensureWorkspaceEntry(state, cwd);
      entry.sessions[target] = delegatedSessionId ? String(delegatedSessionId) : null;
    }
    return state;
  }, { env });
}

// Clear saved delegated threads in exactly one scope: the given host session
// (never the directory), or the directory when no session is given.
// Returns { state, scope, key, cleared } where `cleared` lists the targets
// that actually had a thread id.
export function resetSessions(
  target = "all",
  { cwd = process.cwd(), hostSessionId = null, env = process.env } = {}
) {
  if (target !== "all" && !VALID_TARGETS.includes(target)) {
    throw new Error(`Invalid reset target "${target}". Expected codex, claude, or all.`);
  }
  const targets = target === "all" ? [...VALID_TARGETS] : [target];
  const sKey = normalizeSessionKey(hostSessionId);
  const scope = sKey ? "session" : "workspace";
  const key = sKey || normalizeCwd(cwd);
  const cleared = [];
  const state = updateState((draft) => {
    cleared.length = 0;
    const entry = sKey ? draft.conversations?.[sKey] : draft.workspaces?.[key];
    if (!entry || !entry.sessions) return draft;
    for (const t of targets) {
      if (entry.sessions[t]) cleared.push(t);
      entry.sessions[t] = null;
    }
    return draft;
  }, { env });
  return { state, scope, key, cleared };
}
