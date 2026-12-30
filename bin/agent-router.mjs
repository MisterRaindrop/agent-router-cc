#!/usr/bin/env node
import { discoverCatalog, resolveTargetModel } from "../src/catalog.mjs";
import {
  extractHostCwd,
  extractHostSessionId,
  loadState,
  normalizeSessionKey,
  resolveEffectiveConfig,
  setAutoUpdateConfig,
  VALID_HOSTS,
  VALID_MODES,
} from "../src/state.mjs";
import { formatModelDisplay, formatStatusLine, writeOscTitle } from "../src/statusline.mjs";
import { executeRouteCommand, parseArgv, parseBoolFlag, parseRouteArgs } from "../src/commands.mjs";
import { maybeSpawnBackgroundUpdate, readUpdateState } from "../src/updater.mjs";
import { VERSION } from "../src/version.mjs";

function printHelp() {
  process.stdout.write(`agent-router v${VERSION} — Ultra-thin multi-client default router (AGY / Claude Code / Codex)

Usage:
  agent-router                                                   Open interactive TUI picker
  agent-router ui [--session <id>] [--cwd <dir>]                 Open interactive TUI picker (draft; Enter saves, Esc/q discards)
  agent-router use <off|codex|claude|codex+claude|inherit> [options]
      --session <id>            Apply only to a specific host conversation/session
      --workspace               Override mode for current directory only (no model/effort/fast)
      --global                  Update global default (default when no --session/--workspace
                                and $AGENT_ROUTER_SESSION_ID is unset)
      --model <id|auto>         Update model for selected single target (auto = upstream flagship)
      --effort <level>          Update effort for selected single target
      --fast [on|off]           Toggle fast mode for selected single target
      --codex-model <id|auto>   Update Codex model (works in any mode)
      --codex-effort <level>    Update Codex effort
      --codex-fast <on|off>     Toggle Codex fast mode
      --claude-model <id|auto>  Update Claude model (works in any mode)
      --claude-effort <level>   Update Claude effort
      --claude-fast <on|off>    Toggle Claude fast mode
      --exec                    Delegate only on concrete execution turns (default; discuss/plan stays local)
      --always                  Delegate every turn unconditionally
      --policy <execute|always> Set delegation policy (aliases: exec, all)
      --cwd <dir>               Directory for --workspace (defaults to process.cwd())
  agent-router policy <execute|always> [--session <id> | --global] Switch delegation policy (default: execute)
  agent-router inherit [--session <id> | --workspace]           Drop a session/directory override, follow global again
  agent-router set <codex|claude> [options]                      Update target config without changing mode
      --session <id> | --global
      --model <id|auto>         Set model ID (auto = follow upstream flagship; custom IDs auto-saved)
      --effort <level>          Set reasoning effort (dynamically tracks upstream effort levels)
      --fast [on|off]           Toggle fast mode
  agent-router status [options]                                  Show status or statusLine text
      --json                    Output full state JSON (with live catalog & update status)
      --statusline              Output compact single-line statusLine (reads stdin JSON if piped)
      --host <agy|claude|codex> Host context for statusLine
      --session <id>            Evaluate scope for given host session ID
      --no-color                Disable ANSI colors
      --cwd <dir>               Evaluate scope for given directory
  agent-router run <codex|claude> ["<prompt>" | -] [options]     Execute local CLI provider
      -                         Read the prompt from stdin (also when no prompt is given and stdin is piped)
      --session <id>            Use session-scoped config and resume that session's thread
      --cwd <dir>               Working directory (defaults to process.cwd())
      --new                     Start a fresh session instead of resuming
  agent-router reset [codex|claude|all] [--session <id> | --workspace] [--cwd <dir>]
  agent-router sync [--no-probe] [--json]                        Refresh upstream Codex & Claude model catalogs
  agent-router update [options]                                  Check & apply plugin code auto-update
      --check                   Check for a new plugin version without modifying files
      --auto <on|off>           Enable or disable background auto-update (default: on)
      --interval <hours>        Set background check interval in hours (default: 6)
      --json                    Output result as JSON
  agent-router hook <agy|claude|codex>                           Run host hook (reads stdin JSON)
  agent-router install [agy|claude|codex|all]                    Register plugin, hook, and statusLine
  agent-router uninstall [agy|claude|codex|all]                  Cleanly restore original configs

Unknown or misspelled options are errors; nothing is written when any argument is invalid.
`);
}

// Read stdin as text.
//   firstByteTimeoutMs: give up (returning "") if nothing at all arrives in
//     time — protects against a parent that leaves an idle pipe open.
//   totalTimeoutMs: stop waiting for EOF after this long (statusline).
function readStdin({ firstByteTimeoutMs = 0, totalTimeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (stdin.isTTY) {
      resolve("");
      return;
    }
    let data = "";
    let done = false;
    const timers = [];
    const finish = (timedOut = false) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onEnd);
      if (timedOut) {
        try {
          stdin.destroy();
        } catch {
          // ignore
        }
      } else {
        stdin.pause();
      }
      resolve(data);
    };
    const onData = (chunk) => {
      data += chunk;
      if (timers[0]) {
        clearTimeout(timers[0]);
        timers[0] = null;
      }
    };
    const onEnd = () => finish(false);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onEnd);
    timers.push(firstByteTimeoutMs > 0 ? setTimeout(() => finish(true), firstByteTimeoutMs) : null);
    if (totalTimeoutMs > 0) timers.push(setTimeout(() => finish(true), totalTimeoutMs));
  });
}

function parseJsonObject(text) {
  const raw = String(text || "").trim();
  if (!raw || !raw.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function triggerBackgroundUpdateIfDue(state) {
  try {
    maybeSpawnBackgroundUpdate(state, { env: process.env });
  } catch {
    // never let background update checks interfere with foreground commands
  }
}

const ROUTE_COMMANDS = new Set(["use", "set", "policy", "inherit", "reset", "pick"]);

async function main() {
  const rawArgs = process.argv.slice(2);
  const envSession = normalizeSessionKey(process.env.AGENT_ROUTER_SESSION_ID);
  if (rawArgs.length === 0) {
    const { runTui } = await import("../src/tui.mjs");
    process.exitCode = await runTui({ sessionId: envSession });
    return;
  }

  const cmd = rawArgs[0];
  const rest = rawArgs.slice(1);
  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }
  if (cmd === "-v" || cmd === "--version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (ROUTE_COMMANDS.has(cmd) || VALID_MODES.includes(cmd.toLowerCase())) {
    const parsed = parseRouteArgs(rawArgs, { extraSpec: { cwd: "string" }, env: process.env });
    if (parsed.kind === "pick") {
      throw new Error('"pick" is the in-host picker. In a terminal use: agent-router ui [--session <id>]');
    }
    const cwd = parsed.cwd || process.cwd();
    const { state, text } = executeRouteCommand(parsed, { surface: "cli", cwd, env: process.env });
    const viewSession = parsed.scope === "session" ? parsed.sessionId : envSession;
    writeOscTitle(state, { cwd, sessionId: viewSession });
    process.stdout.write(`${text}\n`);
    triggerBackgroundUpdateIfDue(state);
    return;
  }

  if (cmd === "status") {
    const { positionals, flags } = parseArgv(rest, {
      json: "switch",
      statusline: "switch",
      host: "string",
      session: "string",
      "no-color": "switch",
      cwd: "string",
    });
    if (positionals.length > 0) throw new Error(`Unexpected argument "${positionals[0]}" for status.`);
    const host = flags.host ? flags.host.toLowerCase() : null;
    if (host && !VALID_HOSTS.includes(host)) {
      throw new Error(`Invalid host "${host}". Expected: ${VALID_HOSTS.join(", ")}`);
    }

    let sessionId = flags.session || envSession;
    let cwd = flags.cwd || process.cwd();
    if (flags.statusline && !process.stdin.isTTY) {
      // Hosts pipe a JSON payload; never block the status bar on a silent pipe.
      const piped = parseJsonObject(await readStdin({ firstByteTimeoutMs: 150, totalTimeoutMs: 500 }));
      if (piped) {
        if (!flags.session) sessionId = extractHostSessionId(piped) || sessionId;
        if (!flags.cwd) cwd = extractHostCwd(piped) || cwd;
      }
    }

    const liveCatalog = discoverCatalog({ env: process.env });
    const state = loadState({ env: process.env, catalog: liveCatalog });
    const effective = resolveEffectiveConfig(state, { sessionId, cwd });
    const updateInfo = readUpdateState({ env: process.env });

    if (flags.json) {
      const resolvedModels = {
        codex: resolveTargetModel("codex", effective.codex.model, liveCatalog),
        claude: resolveTargetModel("claude", effective.claude.model, liveCatalog),
      };
      process.stdout.write(
        `${JSON.stringify({ ...state, packageVersion: VERSION, effective, resolvedModels, liveCatalog, updateState: updateInfo }, null, 2)}\n`
      );
      return;
    }
    const color = !flags["no-color"] && process.env.NO_COLOR === undefined;
    if (flags.statusline) {
      process.stdout.write(
        `${formatStatusLine(state, { host, cwd, sessionId, color, catalog: liveCatalog })}\n`
      );
      triggerBackgroundUpdateIfDue(state);
      return;
    }
    const codexModelLabel = formatModelDisplay("codex", effective.codex.model, {
      catalog: liveCatalog,
      short: false,
    });
    const claudeModelLabel = formatModelDisplay("claude", effective.claude.model, {
      catalog: liveCatalog,
      short: false,
    });
    const autoUpdateSummary = state.autoUpdate?.enabled
      ? `on (every ${state.autoUpdate.intervalHours}h${updateInfo.status ? `, last=${updateInfo.status}` : ""})`
      : "off";
    process.stdout.write(
      `${formatStatusLine(state, { host, cwd, sessionId, color: Boolean(color && process.stdout.isTTY), catalog: liveCatalog })}\n`
    );
    process.stdout.write(
      `  version=${VERSION}  mode=${effective.mode} (${effective.scope})  policy=${effective.policy}\n` +
        `  codex:  model=${codexModelLabel}  effort=${effective.codex.effort}  fast=${effective.codex.fast ? "on" : "off"}  (catalog: ${liveCatalog.codex.source})\n` +
        `  claude: model=${claudeModelLabel}  effort=${effective.claude.effort}  fast=${effective.claude.fast ? "on" : "off"}  (catalog: ${liveCatalog.claude.source})\n` +
        `  global: mode=${state.mode}  policy=${state.policy}  auto-update=${autoUpdateSummary}\n`
    );
    return;
  }

  if (cmd === "sync") {
    const { positionals, flags } = parseArgv(rest, {
      "no-probe": "switch",
      json: "switch",
    });
    if (positionals.length > 0) throw new Error(`Unexpected argument "${positionals[0]}" for sync.`);
    const state = loadState({ env: process.env, createIfMissing: false });
    const { syncCatalog } = await import("../src/catalog.mjs");
    const res = await syncCatalog({
      env: process.env,
      probeCodex: !flags["no-probe"],
      codexBin: state.providers?.codex?.bin || "codex",
      codexProviderConfig: state.providers?.codex || {},
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }
    const cx = res.catalog.codex;
    const cl = res.catalog.claude;
    process.stdout.write(
      `✓ 上游模型目录已同步\n` +
        `  Codex  [${cx.source}]: flagship=${cx.defaultModel || "auto (CLI default)"}  models=${cx.models.slice(0, 6).join(", ")}  efforts=${cx.allEfforts.join("/")}\n` +
        `  Claude [${cl.source}]: flagship=${cl.defaultModel || "opus"}  models=${cl.models.slice(0, 6).join(", ")}  efforts=${cl.allEfforts.join("/")}\n`
    );
    if (res.probeError && !flags["no-probe"]) {
      process.stdout.write(`  ℹ Codex app-server 实时探测未成功（已使用本地缓存/兜底）：${res.probeError}\n`);
    }
    return;
  }

  if (cmd === "update") {
    const { positionals, flags } = parseArgv(rest, {
      check: "switch",
      auto: "onoff",
      interval: "string",
      background: "switch",
      json: "switch",
    });
    if (positionals.length > 0) throw new Error(`Unexpected argument "${positionals[0]}" for update.`);

    const hasConfigEdit = flags.auto !== undefined || flags.interval !== undefined;
    if (hasConfigEdit) {
      const patch = {};
      if (flags.auto !== undefined) patch.enabled = parseBoolFlag(flags.auto);
      if (flags.interval !== undefined) patch.intervalHours = Number(flags.interval);
      const updatedState = setAutoUpdateConfig(patch, { env: process.env });
      if (!flags.check) {
        if (flags.json) {
          process.stdout.write(`${JSON.stringify({ autoUpdate: updatedState.autoUpdate }, null, 2)}\n`);
        } else {
          process.stdout.write(
            `✓ 插件自动更新已设为：${updatedState.autoUpdate.enabled ? "开启" : "关闭"}（检查间隔 ${updatedState.autoUpdate.intervalHours} 小时）\n`
          );
        }
        return;
      }
    }

    const { checkAndApplyUpdate } = await import("../src/updater.mjs");
    const result = await checkAndApplyUpdate({
      checkOnly: Boolean(flags.check),
      background: Boolean(flags.background),
      env: process.env,
    });
    if (flags.background) {
      return;
    }
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (result.status === "error") process.exitCode = 1;
      return;
    }
    const prefix =
      result.status === "error"
        ? "⚠"
        : result.status === "updated" || result.status === "up_to_date"
          ? "✓"
          : "ℹ";
    process.stdout.write(`${prefix} ${result.message}\n`);
    if (Array.isArray(result.commits) && result.commits.length > 0) {
      for (const line of result.commits) {
        process.stdout.write(`  · ${line}\n`);
      }
    }
    if (result.status === "error") {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "hook") {
    const { positionals } = parseArgv(rest, {});
    const host = (positionals[0] || "").toLowerCase();
    const [{ runHook }, stdinText] = await Promise.all([
      import("../src/hook.mjs"),
      readStdin({ firstByteTimeoutMs: 5000 }),
    ]);
    const output = runHook(host, stdinText);
    if (output) {
      process.stdout.write(output);
    }
    triggerBackgroundUpdateIfDue(loadState({ env: process.env, createIfMissing: false }));
    return;
  }

  if (cmd === "ui") {
    const { positionals, flags } = parseArgv(rest, { session: "string", cwd: "string" });
    if (positionals.length > 0) throw new Error(`Unexpected argument "${positionals[0]}" for ui.`);
    const { runTui } = await import("../src/tui.mjs");
    process.exitCode = await runTui({
      cwd: flags.cwd || process.cwd(),
      sessionId: flags.session || envSession,
    });
    triggerBackgroundUpdateIfDue(loadState({ env: process.env, createIfMissing: false }));
    return;
  }

  if (cmd === "run") {
    const { positionals, flags } = parseArgv(rest, { session: "string", cwd: "string", new: "switch" });
    const target = (positionals[0] || "").toLowerCase();
    const promptArgs = positionals.slice(1);
    let prompt;
    if (promptArgs.length === 1 && promptArgs[0] === "-") {
      prompt = await readStdin();
    } else if (promptArgs.includes("-")) {
      throw new Error(`"-" (read prompt from stdin) must be the only prompt argument.`);
    } else if (promptArgs.length === 0 && !process.stdin.isTTY) {
      prompt = await readStdin({ firstByteTimeoutMs: 2000 });
    } else {
      prompt = promptArgs.join(" ");
    }
    const { runProvider } = await import("../src/providers/index.mjs");
    const result = await runProvider(target, prompt, {
      cwd: flags.cwd || process.cwd(),
      sessionId: flags.session || envSession,
      newSession: Boolean(flags.new),
    });
    if (result.text) {
      process.stdout.write(`${result.text}${result.text.endsWith("\n") ? "" : "\n"}`);
    }
    triggerBackgroundUpdateIfDue(loadState({ env: process.env, createIfMissing: false }));
    return;
  }

  if (cmd === "install") {
    const { positionals } = parseArgv(rest, {});
    const { installTarget } = await import("../src/installer.mjs");
    const target = (positionals[0] || "all").toLowerCase();
    const results = installTarget(target);
    for (const r of results) {
      const wrapNote = r.wrappedOriginalStatusLine ? " (wrapped existing statusLine)" : "";
      process.stdout.write(`✓ Installed agent-router for ${r.host}${wrapNote}\n`);
      for (const note of r.notes || []) {
        process.stdout.write(`  → ${note}\n`);
      }
    }
    return;
  }

  if (cmd === "uninstall") {
    const { positionals } = parseArgv(rest, {});
    const { uninstallTarget } = await import("../src/installer.mjs");
    const target = (positionals[0] || "all").toLowerCase();
    const results = uninstallTarget(target);
    for (const r of results) {
      process.stdout.write(`✓ Uninstalled agent-router from ${r.host} (original config restored)\n`);
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run "agent-router --help" for usage.`);
}

main().catch((err) => {
  process.stderr.write(`${err?.message || String(err)}\n`);
  process.exitCode = 1;
});
