#!/usr/bin/env node
import {
  extractHostCwd,
  extractHostSessionId,
  loadState,
  normalizeSessionKey,
  resolveEffectiveConfig,
  VALID_HOSTS,
  VALID_MODES,
} from "../src/state.mjs";
import { formatStatusLine, writeOscTitle } from "../src/statusline.mjs";
import { executeRouteCommand, parseArgv, parseRouteArgs } from "../src/commands.mjs";

const VERSION = "2.0.0";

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
      --model <id>              Update model for selected single target (codex or claude mode)
      --effort <level>          Update effort for selected single target
      --fast [on|off]           Toggle fast mode for selected single target
      --codex-model <id>        Update Codex model (works in any mode)
      --codex-effort <level>    Update Codex effort
      --codex-fast <on|off>     Toggle Codex fast mode
      --claude-model <id>       Update Claude model (works in any mode)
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
      --model <id>              Set model ID (auto-added to catalog)
      --effort <level>          Set reasoning effort
      --fast [on|off]           Toggle fast mode
  agent-router status [options]                                  Show status or statusLine text
      --json                    Output full state JSON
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
    const parsed = parseRouteArgs(rawArgs, { extraSpec: { cwd: "string" } });
    if (parsed.kind === "pick") {
      throw new Error('"pick" is the in-host picker. In a terminal use: agent-router ui [--session <id>]');
    }
    const cwd = parsed.cwd || process.cwd();
    const { state, text } = executeRouteCommand(parsed, { surface: "cli", cwd, env: process.env });
    const viewSession = parsed.scope === "session" ? parsed.sessionId : envSession;
    writeOscTitle(state, { cwd, sessionId: viewSession });
    process.stdout.write(`${text}\n`);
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

    const state = loadState();
    const effective = resolveEffectiveConfig(state, { sessionId, cwd });

    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ...state, effective }, null, 2)}\n`);
      return;
    }
    const color = !flags["no-color"] && process.env.NO_COLOR === undefined;
    if (flags.statusline) {
      process.stdout.write(`${formatStatusLine(state, { host, cwd, sessionId, color })}\n`);
      return;
    }
    process.stdout.write(
      `${formatStatusLine(state, { host, cwd, sessionId, color: Boolean(color && process.stdout.isTTY) })}\n`
    );
    process.stdout.write(
      `  mode=${effective.mode} (${effective.scope})  policy=${effective.policy}\n` +
        `  codex:  model=${effective.codex.model}  effort=${effective.codex.effort}  fast=${effective.codex.fast ? "on" : "off"}\n` +
        `  claude: model=${effective.claude.model}  effort=${effective.claude.effort}  fast=${effective.claude.fast ? "on" : "off"}\n` +
        `  global: mode=${state.mode}  policy=${state.policy}\n`
    );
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
