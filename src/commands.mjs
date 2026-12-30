// Shared parsing and execution of route commands.
//
// The same grammar serves the CLI (`agent-router use codex --global`) and the
// host hooks (`/agent-router:route codex --global`), so both accept exactly the
// same flags, reject the same mistakes, and write state the same way.
import {
  AUTO_MODEL,
  discoverCatalog,
  getAllowedEfforts,
  getEffortOptions,
  getSelectableModels,
  isAutoModel,
  resolveTargetModel,
} from "./catalog.mjs";
import {
  DEFAULT_POLICY,
  EFFORT_OPTIONS,
  VALID_MODES,
  VALID_POLICIES,
  VALID_TARGETS,
  applyRouteChange,
  clearSessionRoute,
  clearWorkspaceRoute,
  getSessionOverride,
  getWorkspaceOverride,
  loadState,
  normalizeCwd,
  normalizePolicy,
  normalizeProviderPatch,
  normalizeSessionKey,
  resetSessions,
  resolveEffectiveConfig,
} from "./state.mjs";

export const ROUTE_SLASH = "/agent-router:route";

export function parseBoolFlag(value) {
  if (typeof value === "boolean") return value;
  const normalized = String(value ?? "").trim().toLowerCase();
  if (["on", "true", "1", "yes"].includes(normalized)) return true;
  if (["off", "false", "0", "no"].includes(normalized)) return false;
  throw new Error(`Invalid boolean value "${value}". Expected on|off or true|false.`);
}

function tryParseBool(value) {
  try {
    return parseBoolFlag(value);
  } catch {
    return undefined;
  }
}

export function isControlCommand(input) {
  if (typeof input !== "string") return false;
  return /^\/(?:agent-router:)?route(?:\s|$)/i.test(input.trim());
}

export function tokenizeArgs(input) {
  const tokens = [];
  let current = "";
  let inToken = false;
  let quote = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        i += 1;
        current += input[i];
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (quote) throw new Error(`Unterminated ${quote} quote.`);
  if (inToken) tokens.push(current);
  return tokens;
}

// ---------------------------------------------------------------------------
// Strict flag parser
// ---------------------------------------------------------------------------
//
// spec: { flagName: "switch" | "string" | "onoff" }
//   switch  presence only (`--global`)
//   string  requires a value (`--model X` or `--model=X`)
//   onoff   optional on/off value (`--fast`, `--fast off`, `--fast=on`)
// Unknown flags and repeated flags are errors; nothing is silently ignored.
export function parseArgv(tokens, spec, { shortAliases = {} } = {}) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === "--") {
      positionals.push(...tokens.slice(i + 1));
      break;
    }
    let name = null;
    let inline;
    if (tok.startsWith("--") && tok.length > 2) {
      const eq = tok.indexOf("=");
      name = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
      inline = eq === -1 ? undefined : tok.slice(eq + 1);
    } else if (Object.prototype.hasOwnProperty.call(shortAliases, tok)) {
      name = shortAliases[tok];
    } else if (tok.startsWith("-") && tok !== "-") {
      throw new Error(`Unknown option "${tok}".`);
    } else {
      positionals.push(tok);
      continue;
    }

    const type = Object.prototype.hasOwnProperty.call(spec, name) ? spec[name] : null;
    if (!type) {
      throw new Error(`Unknown option "--${name}".`);
    }
    if (Object.prototype.hasOwnProperty.call(flags, name)) {
      throw new Error(`Option "--${name}" was given more than once.`);
    }

    if (type === "switch") {
      if (inline !== undefined) throw new Error(`Option "--${name}" does not take a value.`);
      flags[name] = true;
    } else if (type === "string") {
      let value = inline;
      if (value === undefined) {
        const next = tokens[i + 1];
        if (next === undefined || next.startsWith("-")) {
          throw new Error(`Missing value for "--${name}".`);
        }
        value = next;
        i += 1;
      }
      if (!String(value).trim()) throw new Error(`Empty value for "--${name}".`);
      flags[name] = String(value).trim();
    } else if (type === "onoff") {
      if (inline !== undefined) {
        flags[name] = parseBoolFlag(inline);
      } else {
        const next = tokens[i + 1];
        const parsed = next === undefined ? undefined : tryParseBool(next);
        if (parsed === undefined) {
          flags[name] = true;
        } else {
          flags[name] = parsed;
          i += 1;
        }
      }
    } else {
      throw new Error(`Internal error: unknown flag type "${type}" for --${name}.`);
    }
  }
  return { positionals, flags };
}

// ---------------------------------------------------------------------------
// Route command grammar
// ---------------------------------------------------------------------------

const SCOPE_FLAGS = { session: "string", global: "switch", workspace: "switch" };
const POLICY_FLAGS = { policy: "string", exec: "switch", always: "switch" };
const SINGLE_PROVIDER_FLAGS = { model: "string", effort: "string", fast: "onoff" };
const PREFIXED_PROVIDER_FLAGS = {
  "codex-model": "string",
  "codex-effort": "string",
  "codex-fast": "onoff",
  "claude-model": "string",
  "claude-effort": "string",
  "claude-fast": "onoff",
};
export const ROUTE_FLAG_SPEC = { ...SCOPE_FLAGS, ...POLICY_FLAGS, ...SINGLE_PROVIDER_FLAGS, ...PREFIXED_PROVIDER_FLAGS };
export const SHORT_ALIASES = { "-g": "global", "-w": "workspace", "-m": "model", "-e": "effort" };

const POLICY_FLAG_NAMES = Object.keys(POLICY_FLAGS);
const PROVIDER_FLAG_NAMES = [...Object.keys(SINGLE_PROVIDER_FLAGS), ...Object.keys(PREFIXED_PROVIDER_FLAGS)];
const FIELDS = ["model", "effort", "fast"];

function extractPolicyFlag(flags) {
  const count = [flags.policy !== undefined, flags.exec === true, flags.always === true].filter(Boolean).length;
  if (count > 1) {
    throw usageError("--policy / --exec / --always 互相冲突，只能指定其中一个。");
  }
  if (flags.exec) return "execute";
  if (flags.always) return "always";
  if (flags.policy !== undefined) {
    const p = normalizePolicy(flags.policy);
    if (!p) throw usageError(`无效的策略 "${flags.policy}"，可用 execute (exec) 或 always (all)。`);
    return p;
  }
  return undefined;
}

function usageError(message) {
  return new Error(message);
}

function rejectFlags(flags, names, context) {
  for (const name of names) {
    if (flags[name] !== undefined) {
      throw usageError(`"--${name}" 不适用于 ${context}。`);
    }
  }
}

function prefixedPatch(flags, target) {
  const patch = {};
  for (const field of FIELDS) {
    const v = flags[`${target}-${field}`];
    if (v !== undefined) patch[field] = v;
  }
  return patch;
}

function singlePatch(flags) {
  const patch = {};
  for (const field of FIELDS) {
    if (flags[field] !== undefined) patch[field] = flags[field];
  }
  return patch;
}

function mergeNoConflict(target, a, b) {
  for (const field of FIELDS) {
    if (a[field] !== undefined && b[field] !== undefined) {
      throw usageError(`"--${field}" 与 "--${target}-${field}" 重复指定，只保留一个。`);
    }
  }
  return { ...a, ...b };
}

function extraFlagNames(extraSpec) {
  return Object.keys(extraSpec);
}

// Parse route arguments (everything after `/route`, or after `agent-router`).
// Returns a command object; throws on any invalid input.
//
//   { kind: "help" }                      bare /route
//   { kind: "pick" }                      /route pick
//   { kind: "status", scope, sessionId }
//   { kind: "reset", target, scope, sessionId }
//   { kind: "inherit", scope, sessionId }
//   { kind: "use", mode, codex, claude, scope, sessionId }
//   { kind: "set", target, patch, scope, sessionId }
//
// scope is "session" | "global" | "workspace" | null (null = caller default).
export function parseRouteArgs(tokens, { extraSpec = {}, env = process.env, catalog = null } = {}) {
  const { positionals, flags } = parseArgv(tokens, { ...ROUTE_FLAG_SPEC, ...extraSpec }, {
    shortAliases: SHORT_ALIASES,
  });
  const extras = {};
  for (const name of extraFlagNames(extraSpec)) {
    if (flags[name] !== undefined) extras[name] = flags[name];
  }

  if (positionals.length === 0) {
    if (Object.keys(flags).length > 0) {
      throw usageError("缺少子命令：可用 off | codex | claude | codex+claude | inherit | set | status | reset | pick。");
    }
    return { kind: "help" };
  }

  const scopeCount = [flags.session !== undefined, flags.global === true, flags.workspace === true].filter(Boolean).length;
  if (scopeCount > 1) {
    throw usageError("--session / --global / --workspace 互相冲突，只能指定其中一个。");
  }
  const scope = flags.session !== undefined ? "session" : flags.global ? "global" : flags.workspace ? "workspace" : null;
  const base = { scope, sessionId: flags.session ?? null, ...extras };

  const head = positionals[0].toLowerCase();
  const expectPositionals = (n, usage) => {
    if (positionals.length > n) {
      throw usageError(`多余的参数 "${positionals.slice(n).join(" ")}"。用法：${usage}`);
    }
  };

  if (head === "pick") {
    expectPositionals(1, "/route pick");
    if (Object.keys(flags).length > 0) throw usageError("pick 不接受任何参数。");
    return { kind: "pick" };
  }

  if (head === "status") {
    expectPositionals(1, "status [--session ID]");
    rejectFlags(flags, ["global", "workspace", ...POLICY_FLAG_NAMES, ...PROVIDER_FLAG_NAMES], "status");
    return { kind: "status", ...base };
  }

  if (head === "reset") {
    expectPositionals(2, "reset [codex|claude|all] [--session ID | --workspace]");
    rejectFlags(flags, ["global", ...POLICY_FLAG_NAMES, ...PROVIDER_FLAG_NAMES], "reset");
    const target = (positionals[1] || "all").toLowerCase();
    if (target !== "all" && !VALID_TARGETS.includes(target)) {
      throw usageError(`无效的 reset 目标 "${target}"，可用 codex、claude、all。`);
    }
    return { kind: "reset", target, ...base };
  }

  if (head === "policy") {
    const usage = "policy <execute|always> [--session ID | --global]";
    expectPositionals(2, usage);
    rejectFlags(flags, [...POLICY_FLAG_NAMES, ...PROVIDER_FLAG_NAMES], "policy");
    if (scope === "workspace") throw usageError("policy 不支持 --workspace，请按会话或全局设置。");
    const policy = normalizePolicy(positionals[1]);
    if (!policy) throw usageError(`用法：${usage}（支持简写 exec / all）`);
    return { kind: "policy", policy, ...base };
  }

  const isUseInherit = head === "use" && (positionals[1] || "").toLowerCase() === "inherit";
  if (head === "inherit" || isUseInherit) {
    expectPositionals(isUseInherit ? 2 : 1, "inherit [--session ID | --workspace]");
    rejectFlags(flags, [...POLICY_FLAG_NAMES, ...PROVIDER_FLAG_NAMES], "inherit");
    if (scope === "global") throw usageError("inherit 是撤销会话/目录覆盖、恢复跟随全局，不能与 --global 同用。");
    return { kind: "inherit", ...base };
  }

  if (head === "set") {
    const usage = "set <codex|claude> [--model M] [--effort E] [--fast on|off] [--exec|--always] [--session ID | --global]";
    expectPositionals(2, usage);
    const target = (positionals[1] || "").toLowerCase();
    if (!VALID_TARGETS.includes(target)) throw usageError(`用法：${usage}`);
    if (scope === "workspace") throw usageError("set 不支持 --workspace：目录作用域只覆盖模式，参数与策略请按会话或全局设置。");
    const other = target === "codex" ? "claude" : "codex";
    rejectFlags(flags, FIELDS.map((f) => `${other}-${f}`), `set ${target}`);
    const policy = extractPolicyFlag(flags);
    const patch = normalizeProviderPatch(
      target,
      mergeNoConflict(target, singlePatch(flags), prefixedPatch(flags, target)),
      { env, catalog }
    );
    if (Object.keys(patch).length === 0 && policy === undefined) {
      throw usageError("没有要修改的参数：至少给出 --model、--effort、--fast、--exec 或 --always 之一。");
    }
    return { kind: "set", target, patch, policy, ...base };
  }

  let mode = head;
  let modeUsage = "<off|codex|claude|codex+claude|inherit>";
  if (head === "use") {
    mode = (positionals[1] || "").toLowerCase();
    expectPositionals(2, `use ${modeUsage} [选项]`);
    if (!mode) throw usageError(`用法：use ${modeUsage} [选项]`);
  } else {
    expectPositionals(1, `${modeUsage} [选项]`);
  }
  if (!VALID_MODES.includes(mode)) {
    throw usageError(
      `未知子命令 "${positionals[head === "use" ? 1 : 0]}"。可用：off | codex | claude | codex+claude | inherit | set <codex|claude> | status | reset | pick。`
    );
  }

  const single = singlePatch(flags);
  let codex = prefixedPatch(flags, "codex");
  let claude = prefixedPatch(flags, "claude");
  if (Object.keys(single).length > 0) {
    if (mode === "codex") codex = mergeNoConflict("codex", single, codex);
    else if (mode === "claude") claude = mergeNoConflict("claude", single, claude);
    else if (mode === "codex+claude") {
      throw usageError("codex+claude 模式下 --model/--effort/--fast 有歧义，请改用 --codex-model/--codex-effort/--codex-fast 或 --claude-*。");
    } else {
      throw usageError("off 模式没有目标端，--model/--effort/--fast 无处可用；请用 set <codex|claude> 调参。");
    }
  }
  const policy = extractPolicyFlag(flags);
  codex = normalizeProviderPatch("codex", codex, { env, catalog });
  claude = normalizeProviderPatch("claude", claude, { env, catalog });
  if (scope === "workspace" && (Object.keys(codex).length > 0 || Object.keys(claude).length > 0 || policy !== undefined)) {
    throw usageError("--workspace 只覆盖当前目录的模式，不能同时调参或改策略；请按会话或全局设置。");
  }
  return { kind: "use", mode, policy, codex, claude, ...base };
}

// Parse a host-typed `/route ...` line. Returns null if it is not a route
// command, and { kind: "error", message } when it is malformed.
export function parseRouteCommand(input, { env = process.env, catalog = null } = {}) {
  if (!isControlCommand(input)) return null;
  try {
    const tokens = tokenizeArgs(input.trim());
    return parseRouteArgs(tokens.slice(1), { env, catalog });
  } catch (err) {
    return { kind: "error", message: err.message };
  }
}

// ---------------------------------------------------------------------------
// Descriptions
// ---------------------------------------------------------------------------

export function fullBadge(cfg, { target = null, catalog = null } = {}) {
  let modelLabel = cfg.model;
  if (target && catalog) {
    const info = resolveTargetModel(target, cfg.model, catalog);
    modelLabel = info.isAuto ? (info.resolved ? `auto→${info.resolved}` : "auto") : info.configured;
  }
  return `${modelLabel} · ${cfg.effort}${cfg.fast ? " · fast" : ""}`;
}

function codeFn(markdown) {
  return markdown ? (s) => `\`${s}\`` : (s) => s;
}

function policyTag(policy) {
  return (policy || DEFAULT_POLICY) === "always" ? "always" : "exec";
}

export function describeRoute({ mode, policy, codex, claude }, { markdown = true, catalog = null } = {}) {
  const code = codeFn(markdown);
  const b = markdown ? (s) => `**${s}**` : (s) => s;
  const p = policy ? ` [${policyTag(policy)}]` : "";
  if (mode === "codex") return `${b("Codex")} (${code(fullBadge(codex, { target: "codex", catalog }))})${p}`;
  if (mode === "claude") return `${b("Claude")} (${code(fullBadge(claude, { target: "claude", catalog }))})${p}`;
  if (mode === "codex+claude") {
    return `${b("Codex + Claude")} (Codex ${code(fullBadge(codex, { target: "codex", catalog }))} + Claude ${code(fullBadge(claude, { target: "claude", catalog }))})${p}`;
  }
  return `${b("OFF")}（原生主模型）`;
}

export function describeGlobal(state, opts) {
  return describeRoute({ mode: state.mode, policy: state.policy, codex: state.codex, claude: state.claude }, opts);
}

const SOURCE_LABEL = { session: "会话覆盖", workspace: "目录覆盖", global: "跟随全局" };

function inheritHint(surface, sessionId) {
  if (surface === "cli") return `agent-router inherit --session ${sessionId}`;
  return `${ROUTE_SLASH} inherit`;
}

function workspaceInheritHint(surface) {
  if (surface === "cli") return "agent-router inherit --workspace";
  return `${ROUTE_SLASH} inherit --workspace`;
}

// After a write to a broader layer, say if a narrower layer still wins for the
// caller, and how to drop it.
function shadowNote(state, { surface, sessionId, cwd, writtenScope, markdown, catalog = null }) {
  const sid = normalizeSessionKey(sessionId);
  if (writtenScope !== "session" && sid && getSessionOverride(state, sid)) {
    const eff = resolveEffectiveConfig(state, { sessionId: sid, cwd });
    const hint = markdown ? `\`${inheritHint(surface, sid)}\`` : inheritHint(surface, sid);
    return `｜当前会话仍覆盖为 ${describeRoute(eff, { markdown, catalog })}（运行 ${hint} 恢复跟随全局）`;
  }
  if (writtenScope === "global" && getWorkspaceOverride(state, cwd)) {
    const eff = resolveEffectiveConfig(state, { sessionId: sid, cwd });
    const hint = markdown ? `\`${workspaceInheritHint(surface)}\`` : workspaceInheritHint(surface);
    return `｜当前目录仍覆盖为 ${describeRoute(eff, { markdown, catalog })}（运行 ${hint} 恢复跟随全局）`;
  }
  return "";
}

export function formatStatusReport(
  state,
  { sessionId = null, cwd = process.cwd(), markdown = true, env = process.env, catalog = null } = {}
) {
  const live = catalog || discoverCatalog({ env });
  const sid = normalizeSessionKey(sessionId);
  const eff = resolveEffectiveConfig(state, { sessionId: sid, cwd });
  const who = sid ? "当前会话" : "当前目录";
  return `ℹ ${who} → ${describeRoute(eff, { markdown, catalog: live })}（${SOURCE_LABEL[eff.scope]}）｜全局默认 → ${describeGlobal(state, { markdown, catalog: live })}`;
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

export class RouteScopeError extends Error {}

function missingSessionError(kind) {
  const example = kind === "set" ? `${ROUTE_SLASH} set codex --fast on --global` : `${ROUTE_SLASH} codex --global`;
  return new RouteScopeError(
    `无法获取当前会话 ID，未做任何修改。要改全局默认请加 --global（例如 ${example}）；只改当前目录请加 --workspace。`
  );
}

// Decide which layer a command writes to.
//   hook surfaces (agy/claude): default = the host conversation; if the host
//     gave no id, refuse instead of silently writing the global default.
//   cli: default = $AGENT_ROUTER_SESSION_ID if set, else global (reset: the
//     directory's threads; inherit: refuse).
function resolveTargetScope(cmd, { surface, hostSessionId, env }) {
  if (cmd.scope === "session") {
    const sid = normalizeSessionKey(cmd.sessionId);
    if (!sid) throw new RouteScopeError("--session 需要非空的会话 ID。");
    return { scope: "session", sessionId: sid };
  }
  if (cmd.scope === "global" || cmd.scope === "workspace") {
    return { scope: cmd.scope, sessionId: null };
  }
  const sid = surface === "cli" ? normalizeSessionKey(env?.AGENT_ROUTER_SESSION_ID) : normalizeSessionKey(hostSessionId);
  if (sid) return { scope: "session", sessionId: sid };
  if (surface !== "cli") throw missingSessionError(cmd.kind);
  if (cmd.kind === "reset") return { scope: "workspace", sessionId: null };
  if (cmd.kind === "inherit") {
    throw new RouteScopeError(
      "inherit 需要会话：请加 --session 并给出真实会话 ID（或设置 AGENT_ROUTER_SESSION_ID）；恢复当前目录跟随全局请用 --workspace。"
    );
  }
  return { scope: "global", sessionId: null };
}

function scopeLabel(scope, { sessionId, cwd, markdown }) {
  const code = codeFn(markdown);
  if (scope === "session") return `当前会话 ${code(sessionId)}`;
  if (scope === "workspace") return `当前目录 ${code(normalizeCwd(cwd))}`;
  return "全局默认";
}

// Execute a parsed route command (not help/pick). Returns { text, state }.
// Throws on invalid input; nothing is written in that case.
export function executeRouteCommand(
  cmd,
  { surface = "cli", hostSessionId = null, cwd = process.cwd(), env = process.env, markdown = surface !== "cli", catalog = null } = {}
) {
  if (!cmd || cmd.kind === "error") throw new Error(cmd?.message || "Invalid route command.");
  if (cmd.kind === "help" || cmd.kind === "pick") {
    throw new Error(`"${cmd.kind}" is interactive and is handled by the host hook or the TUI.`);
  }
  const live = catalog || discoverCatalog({ env });
  // The conversation whose view we report (may differ from the write target,
  // e.g. `--global` typed inside a conversation).
  const viewerSid =
    normalizeSessionKey(cmd.scope === "session" ? cmd.sessionId : null) ||
    normalizeSessionKey(surface === "cli" ? env?.AGENT_ROUTER_SESSION_ID : hostSessionId);

  if (cmd.kind === "status") {
    const state = loadState({ env, catalog: live });
    return { state, text: formatStatusReport(state, { sessionId: viewerSid, cwd, markdown, env, catalog: live }) };
  }

  const { scope, sessionId } = resolveTargetScope(cmd, { surface, hostSessionId, env });
  const label = scopeLabel(scope, { sessionId, cwd, markdown });

  if (cmd.kind === "reset") {
    if (scope === "global") throw new RouteScopeError("reset 只清空会话或目录的续聊线程，不支持 --global。");
    const res = resetSessions(cmd.target, { cwd, hostSessionId: scope === "session" ? sessionId : null, env });
    const which = cmd.target === "all" ? "codex / claude" : cmd.target;
    const detail = res.cleared.length > 0 ? `（实际清除：${res.cleared.join("、")}）` : "（原本就没有记录）";
    return { state: res.state, text: `✓ 已清空${label}的 ${which} 续聊线程${detail}` };
  }

  if (cmd.kind === "inherit") {
    if (scope === "session") {
      const before = loadState({ env, createIfMissing: false, catalog: live });
      const had = getSessionOverride(before, sessionId);
      const state = clearSessionRoute(sessionId, { env });
      const eff = resolveEffectiveConfig(state, { sessionId, cwd });
      const src = eff.scope === "workspace" ? "当前目录" : "全局默认";
      const head = had ? `✓ ${label}已取消覆盖，恢复跟随${src}` : `ℹ ${label}本来就没有覆盖，正跟随${src}`;
      return { state, text: `${head} → ${describeRoute(eff, { markdown, catalog: live })}` };
    }
    const before = loadState({ env, createIfMissing: false, catalog: live });
    const had = getWorkspaceOverride(before, cwd);
    const state = clearWorkspaceRoute(cwd, { env });
    const eff = resolveEffectiveConfig(state, { sessionId: null, cwd });
    const head = had ? `✓ ${label}已取消覆盖，恢复跟随全局默认` : `ℹ ${label}本来就没有覆盖，正跟随全局默认`;
    return { state, text: `${head} → ${describeRoute(eff, { markdown, catalog: live })}` };
  }

  if (cmd.kind === "policy") {
    const state = applyRouteChange({ scope, sessionId, cwd, policy: cmd.policy }, { env, catalog: live });
    const desc =
      cmd.policy === "execute"
        ? "execute（仅正式执行时委派，讨论/规划留当前主模型）"
        : "always（每轮无条件委派）";
    const note = shadowNote(state, { surface, sessionId: viewerSid, cwd, writtenScope: scope, markdown, catalog: live });
    return { state, text: `✓ ${label} 触发策略 → ${codeFn(markdown)(desc)}${note}` };
  }

  if (cmd.kind === "use" || cmd.kind === "set") {
    const change =
      cmd.kind === "use"
        ? { mode: cmd.mode, policy: cmd.policy, codex: cmd.codex, claude: cmd.claude }
        : { policy: cmd.policy, [cmd.target]: cmd.patch };
    const state = applyRouteChange({ scope, sessionId, cwd, ...change }, { env, catalog: live });

    let what;
    if (scope === "global") {
      what = describeGlobal(state, { markdown, catalog: live });
    } else {
      const eff = resolveEffectiveConfig(state, { sessionId, cwd });
      what = describeRoute(eff, { markdown, catalog: live });
    }
    let head;
    if (cmd.kind === "set") {
      const effCfg = scope === "global" ? state : resolveEffectiveConfig(state, { sessionId, cwd });
      const cfg = effCfg[cmd.target];
      const name = cmd.target === "codex" ? "Codex" : "Claude";
      const pSuffix = cmd.policy ? ` [${policyTag(effCfg.policy)}]` : "";
      head = `✓ ${label} ${name} 参数 → ${codeFn(markdown)(fullBadge(cfg, { target: cmd.target, catalog: live }))}${pSuffix}`;
    } else {
      head = `✓ ${label} → ${what}`;
    }
    const note = shadowNote(state, { surface, sessionId: viewerSid, cwd, writtenScope: scope, markdown, catalog: live });
    return { state, text: `${head}${note}` };
  }

  throw new Error(`Unsupported route command "${cmd.kind}".`);
}

// ---------------------------------------------------------------------------
// Interactive surfaces: zero-model control panel and the two-round picker
// ---------------------------------------------------------------------------

export function buildControlPanel(state, { sessionId = null, cwd = process.cwd(), env = process.env, catalog = null } = {}) {
  const live = catalog || discoverCatalog({ env });
  const sid = normalizeSessionKey(sessionId);
  const lines = ["**⚡ agent-router 控制面板**", ""];
  if (sid) {
    const eff = resolveEffectiveConfig(state, { sessionId: sid, cwd });
    lines.push(`- 当前会话：${describeRoute(eff, { catalog: live })}（${SOURCE_LABEL[eff.scope]}）`);
  } else {
    lines.push("- 当前会话：未获取到会话 ID（带参命令需加 `--global` 或 `--workspace`）");
  }
  lines.push(`- 全局默认：${describeGlobal(state, { catalog: live })}`);
  lines.push("");
  lines.push("快捷命令（复制即用，Hook 内直接执行，不调用模型）：");
  for (const c of ["codex", "claude", "codex+claude", "off", "inherit", "set codex --fast on"]) {
    lines.push(`- \`${ROUTE_SLASH} ${c}\``);
  }
  lines.push("");
  lines.push("加 `--global` 改全局默认；`status` 查看状态；`reset` 清空本会话续聊线程。");
  const ui = sid ? `agent-router ui --session ${sid}` : "agent-router ui";
  lines.push(`图形弹窗：\`${ROUTE_SLASH} pick\` ｜ 零延迟终端面板：\`${ui}\``);
  return lines.join("\n");
}

function formatPickerModelOption(target, model, catalog) {
  if (isAutoModel(model)) {
    const resolved = catalog?.[target]?.defaultModel;
    return resolved ? `auto (跟随上游最新: ${resolved})` : "auto (跟随上游最新)";
  }
  return model;
}

function formatShellArg(value) {
  const s = String(value);
  if (/^[A-Za-z0-9._:@/-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// Option 2 interactive picker instruction for bare /route (and /route pick).
// Everything in it (conversation id, current values, live catalog) comes from
// live state + local CLI caches right now so the model never reads files or
// invents placeholders.
export function buildPickInstruction(
  state,
  { sessionId, cwd = process.cwd(), host = "agy", env = process.env, catalog = null } = {}
) {
  const live = catalog || discoverCatalog({ env });
  const sid = normalizeSessionKey(sessionId);
  if (!sid) throw missingSessionError("route");
  const sidArg = formatShellArg(sid);
  const eff = resolveEffectiveConfig(state, { sessionId: sid, cwd });
  const hasSessionOverride = Boolean(getSessionOverride(state, sid));
  const md = { markdown: false, catalog: live };
  const tool = host === "claude" ? "AskUserQuestion" : "ask_question";
  const multi = host === "claude" ? "multiSelect: true" : "is_multi_select: true";
  const single = host === "claude" ? "multiSelect: false" : "is_multi_select: false";
  const runNote = host === "claude" ? "用 Bash 工具" : "run_command，BypassSandbox: true";
  const q = (s) => `\`${s}\``;
  const useSession = (mode) => q(`agent-router use ${mode} --session ${sidArg}`);
  const useGlobal = (mode) => q(`AGENT_ROUTER_SESSION_ID=${sidArg} agent-router use ${mode} --global`);

  const directSession = "直接用当前参数（仅当前会话）";
  const tune = "调整模型 / 思考深度 / Fast / 触发策略";
  const directGlobal = "直接用当前参数（设为全局默认）";
  const inherit = "恢复跟随全局 (inherit)";
  const q2Options = [q(`(Recommended) ${directSession}`), q(tune), q(directGlobal)];
  if (hasSessionOverride) q2Options.push(q(inherit));

  const codexList = getSelectableModels("codex", state, live).map((m) =>
    formatPickerModelOption("codex", m, live)
  );
  const claudeList = getSelectableModels("claude", state, live).map((m) =>
    formatPickerModelOption("claude", m, live)
  );
  const codexCurrentModel = formatPickerModelOption("codex", eff.codex.model, live);
  const claudeCurrentModel = formatPickerModelOption("claude", eff.claude.model, live);
  const codexEfforts = getAllowedEfforts("codex", live);
  const claudeEfforts = getAllowedEfforts("claude", live);

  const policyOpts =
    eff.policy === "always"
      ? `${q("(Recommended) always（每轮全部委派）")}、${q("exec（讨论/规划留本端，仅正式执行时委派）")}`
      : `${q("(Recommended) exec（讨论/规划留本端，仅正式执行时委派）")}、${q("always（每轮全部委派）")}`;

  return [
    `[agent-router picker] 当前会话 ID：${sid}｜当前会话生效：${describeRoute(eff, md)}（${SOURCE_LABEL[eff.scope]}）｜全局默认：${describeGlobal(state, md)}`,
    `不要读文件、不要 ls、不要查 --help。全程只运行 1 条命令（${runNote}），用一行复述结果并结束。`,
    `第 1 次 ${tool} 只放 2 张卡：`,
    `- Q1「启用哪些目标端？」(${multi})：${q(`Codex (${fullBadge(eff.codex, { target: "codex", catalog: live })})`)}、${q(`Claude (${fullBadge(eff.claude, { target: "claude", catalog: live })})`)}、${q("Off (关闭路由)")}。禁止写死组合项。`,
    `- Q2「生效方式」(${single})：${q2Options.join("、")}。`,
    `第 1 次作答后按顺序处理，直接运行命令的分支不再弹第 2 次。`,
    ...(hasSessionOverride ? [`- 若 Q2 选「${inherit}」→ 直接运行 \`agent-router inherit --session ${sidArg}\` 并结束。`] : []),
    `- 由 Q1 确定 mode。勾了 Off 或全不勾 → off。否则只勾 Codex → codex，只勾 Claude → claude，两端都勾 → codex+claude。`,
    `- 若 mode 为 off，Q2 选「${directGlobal}」时运行 ${useGlobal("off")}，否则运行 ${useSession("off")}。执行后结束。`,
    `- 若 mode ≠ off 且 Q2 选「${directSession}」→ 直接运行 ${useSession("<mode>")}。`,
    `- 若 mode ≠ off 且 Q2 选「${directGlobal}」→ 直接运行 ${useGlobal("<mode>")}。`,
    `- 仅当 Q2 选「${tune}」且 mode ≠ off 时，再调用 1 次 ${tool}，按以下顺序出卡，只为 Q1 勾选的端展示参数。`,
    `  * 触发策略（${single}）：${policyOpts}。`,
    `  * 勾了 Codex 时含：Codex 模型（当前 ${codexCurrentModel} 排第一带 Recommended，候选：${codexList.join(" / ")}，自带 Other）、Codex 思考深度（当前 ${eff.codex.effort} 排第一，候选：${codexEfforts.join(" / ")}）、Codex Fast（当前 ${eff.codex.fast ? "on" : "off"} 排第一，候选：off / on）。`,
    `  * 勾了 Claude 时含：Claude 模型（当前 ${claudeCurrentModel} 排第一带 Recommended，候选：${claudeList.join(" / ")}，自带 Other）、Claude 思考深度（当前 ${eff.claude.effort} 排第一，候选：${claudeEfforts.join(" / ")}）、Claude Fast（当前 ${eff.claude.fast ? "on" : "off"} 排第一，候选：off / on）。`,
    `  * 最后一张「生效范围」（${single}）：${q("(Recommended) 仅当前会话")}、${q("设为全局默认")}。`,
    `第 2 次作答后按「生效范围」只运行 1 条命令。`,
    `- 「仅当前会话」→ ${useSession("<mode>")}，仅追加相对当前生效值发生变化的策略或参数，未改字段不要传，保留原有继承关系。`,
    `- 「设为全局默认」→ ${useGlobal("<mode>")}，必须追加本次确认的触发策略（\`--exec\` / \`--always\` 二选一）和已勾选端的完整参数，即使与当前会话生效值相同也要传。`,
    `只传已勾选端的参数。Codex 用 \`--codex-model\`、\`--codex-effort\`、\`--codex-fast\`，Claude 用 \`--claude-model\`、\`--claude-effort\`、\`--claude-fast\`。模型选 auto 时传 \`auto\`，Fast 传 \`on\` 或 \`off\`。`,
  ].join("\n");
}
