import { discoverCatalog, resolveTargetModel } from "./catalog.mjs";
import { DEFAULT_POLICY, resolveEffectiveConfig } from "./state.mjs";
import { isControlCommand, parseBoolFlag, parseRouteCommand } from "./commands.mjs";

export { isControlCommand, parseBoolFlag, parseRouteCommand };

export function isNestedSubprocess(env = process.env) {
  const depth = Number(env?.AGENT_ROUTER_DEPTH);
  return Number.isFinite(depth) && depth >= 1;
}

export function isEscapeInput(input) {
  if (typeof input !== "string") return false;
  const trimmed = input.trim();
  return /^[@!]local(?:\s|$)/i.test(trimmed);
}

export function isForceExecInput(input) {
  if (typeof input !== "string") return false;
  const trimmed = input.trim();
  return /^[@!]exec(?:\s|$)/i.test(trimmed);
}

export function formatProviderParams(cfg, { target = null, catalog = null } = {}) {
  let modelLabel = cfg.model;
  if (target && catalog) {
    const info = resolveTargetModel(target, cfg.model, catalog);
    modelLabel = info.isAuto ? (info.resolved ? `auto(${info.resolved})` : "auto") : info.configured;
  }
  return `model=${modelLabel}, effort=${cfg.effort}, fast=${cfg.fast ? "on" : "off"}`;
}

export const PROMPT_EOF = "AGENT_ROUTER_EOF";

// The task text goes through stdin via a quoted heredoc, so quotes, backticks
// and `$` in it reach the delegate verbatim without any shell escaping.
function runCommand(target, sessionFlag) {
  return `agent-router run ${target}${sessionFlag} - <<'${PROMPT_EOF}'`;
}

function quoteSessionArg(sessionId) {
  const s = String(sessionId);
  if (/^[A-Za-z0-9._:@/-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const STDIN_NOTE = `（任务说明写在下一行起，最后单独一行 ${PROMPT_EOF} 结束；若正文含该词则换不冲突的结束符；quoted heredoc 无需转义引号/反引号）`;
const EXEC_GUARD =
  "若本轮仅是讨论、问答、方案设计、代码解读或做计划，请由当前主模型直接回复，不要委派；只有进入正式落地执行（改代码、写测试、修 Bug、重构等）时，再整理清晰任务说明并";

export function buildOneLiner({
  mode,
  policy = DEFAULT_POLICY,
  forceExec = false,
  host = null,
  state,
  codexCfg = null,
  claudeCfg = null,
  sessionId = null,
  catalog = null,
  env = process.env,
}) {
  if (!mode || mode === "off") return null;

  const live = catalog || discoverCatalog({ env });
  const codex = codexCfg || state.codex;
  const claude = claudeCfg || state.claude;
  const codexParams = formatProviderParams(codex, { target: "codex", catalog: live });
  const claudeParams = formatProviderParams(claude, { target: "claude", catalog: live });
  const sessionFlag = sessionId ? ` --session ${quoteSessionArg(sessionId)}` : "";
  const execOnly = !forceExec && policy !== "always";

  if (mode === "codex") {
    if (host === "codex") return null;
    if (execOnly) {
      return `[agent-router | exec] ${EXEC_GUARD}交给 Codex 执行：运行 \`${runCommand("codex", sessionFlag)}\`${STDIN_NOTE}（当前配置：${codexParams}），并将执行结果返回给用户。`;
    }
    return `[agent-router] 本轮任务请直接交给 Codex 执行：运行 \`${runCommand("codex", sessionFlag)}\`${STDIN_NOTE}（当前配置：${codexParams}），并将执行结果直接返回给用户。`;
  }

  if (mode === "claude") {
    if (host === "claude") return null;
    if (execOnly) {
      return `[agent-router | exec] ${EXEC_GUARD}交给 Claude 执行：运行 \`${runCommand("claude", sessionFlag)}\`${STDIN_NOTE}（当前配置：${claudeParams}），并将执行结果返回给用户。`;
    }
    return `[agent-router] 本轮任务请直接交给 Claude 执行：运行 \`${runCommand("claude", sessionFlag)}\`${STDIN_NOTE}（当前配置：${claudeParams}），并将执行结果直接返回给用户。`;
  }

  if (mode === "codex+claude") {
    if (host === "codex") {
      if (execOnly) {
        return `[agent-router | exec] ${EXEC_GUARD}由本端 Codex 负责自身部分，并调用 \`${runCommand("claude", sessionFlag)}\`${STDIN_NOTE}（当前配置：${claudeParams}）协同完成并汇总结果。`;
      }
      return `[agent-router] 本轮任务请由本端 Codex 负责自身部分，并调用 \`${runCommand("claude", sessionFlag)}\`${STDIN_NOTE}（当前配置：${claudeParams}）协同完成并汇总结果。`;
    }
    if (host === "claude") {
      if (execOnly) {
        return `[agent-router | exec] ${EXEC_GUARD}由本端 Claude 负责自身部分，并调用 \`${runCommand("codex", sessionFlag)}\`${STDIN_NOTE}（当前配置：${codexParams}）协同完成并汇总结果。`;
      }
      return `[agent-router] 本轮任务请由本端 Claude 负责自身部分，并调用 \`${runCommand("codex", sessionFlag)}\`${STDIN_NOTE}（当前配置：${codexParams}）协同完成并汇总结果。`;
    }
    if (execOnly) {
      return `[agent-router | exec] ${EXEC_GUARD}协同调用 Codex（${codexParams}）与 Claude（${claudeParams}）完成，分别通过 \`${runCommand("codex", sessionFlag)}\` 与 \`${runCommand("claude", sessionFlag)}\`${STDIN_NOTE}执行并汇总结果。`;
    }
    return `[agent-router] 本轮任务请协同调用 Codex（${codexParams}）与 Claude（${claudeParams}）完成，分别通过 \`${runCommand("codex", sessionFlag)}\` 与 \`${runCommand("claude", sessionFlag)}\`${STDIN_NOTE}执行并汇总结果。`;
  }

  return null;
}

export function evaluateRoute({
  state,
  host = null,
  prompt = "",
  cwd = process.cwd(),
  sessionId = null,
  env = process.env,
  catalog = null,
}) {
  const effective = resolveEffectiveConfig(state, { sessionId, cwd });
  const { mode, policy, scope, workspaceKey, sessionKey, hostSessionId, codex, claude } = effective;

  if (isNestedSubprocess(env)) {
    return { action: "pass", reason: "nested_depth", mode, policy, scope, workspaceKey, sessionKey, hostSessionId, message: null };
  }

  if (isControlCommand(prompt)) {
    return { action: "control", reason: "route_command", mode, policy, scope, workspaceKey, sessionKey, hostSessionId, message: null };
  }

  if (isEscapeInput(prompt)) {
    return { action: "pass", reason: "local_escape", mode, policy, scope, workspaceKey, sessionKey, hostSessionId, message: null };
  }

  if (mode === "off") {
    return { action: "pass", reason: "mode_off", mode, policy, scope, workspaceKey, sessionKey, hostSessionId, message: null };
  }

  if ((mode === "codex" && host === "codex") || (mode === "claude" && host === "claude")) {
    return { action: "pass", reason: "self_host", mode, policy, scope, workspaceKey, sessionKey, hostSessionId, message: null };
  }

  // Always pass the host conversation id when we have one, even if the mode
  // came from global/workspace, so each conversation keeps its own delegated
  // thread instead of colliding on the directory's thread.
  const message = buildOneLiner({
    mode,
    policy,
    forceExec: isForceExecInput(prompt),
    host,
    state,
    codexCfg: codex,
    claudeCfg: claude,
    sessionId: hostSessionId,
    catalog,
    env,
  });
  if (!message) {
    return { action: "pass", reason: "no_message", mode, policy, scope, workspaceKey, sessionKey, hostSessionId, message: null };
  }

  return { action: "inject", reason: "routed", mode, policy, scope, workspaceKey, sessionKey, hostSessionId, message };
}
