import fs from "node:fs";
import path from "node:path";
import {
  atomicWriteJson,
  extractHostCwd,
  extractHostSessionId,
  getRuntimeDir,
  loadState,
} from "./state.mjs";
import {
  evaluateRoute,
  isNestedSubprocess,
  parseRouteCommand,
} from "./router.mjs";
import {
  buildControlPanel,
  buildPickInstruction,
  executeRouteCommand,
} from "./commands.mjs";
import {
  formatStatusLine,
  writeOscTitle,
} from "./statusline.mjs";

const MAX_TRACKED_TURNS = 200;

function getAgyTurnsPath(env = process.env) {
  return path.join(getRuntimeDir(env), "agy-turns.json");
}

function readAgyTurns(env = process.env) {
  try {
    const raw = fs.readFileSync(getAgyTurnsPath(env), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeAgyTurns(turns, env = process.env) {
  const entries = Object.entries(turns);
  let trimmed = turns;
  if (entries.length > MAX_TRACKED_TURNS) {
    entries.sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0));
    trimmed = Object.fromEntries(entries.slice(0, MAX_TRACKED_TURNS));
  }
  try {
    atomicWriteJson(getAgyTurnsPath(env), trimmed);
  } catch {
    // ignore runtime cache write errors
  }
}

function stripInlineMarkdown(text) {
  return String(text || "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

// AGY's current hookcaller panics ("type mismatch: cannot convert string to message")
// if systemMessage.metadata contains string entries like user_markdown, whereas
// errorMessage.userMessage + terminationBehavior:"terminate" renders immediately
// inline to the user with zero model calls and zero context pollution.
function agyMarkdownTerminate(markdown) {
  return {
    injectSteps: [
      {
        errorMessage: {
          userMessage: stripInlineMarkdown(markdown),
        },
      },
    ],
    terminationBehavior: "terminate",
  };
}

function agyInject(text) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: text,
        },
      },
    ],
  };
}

// Run a parsed route command for a hook surface and return a one-line receipt
// (errors become a ⚠ line; nothing is written on error).
function runRouteForHook(cmd, { surface, cwd, sessionId, env }) {
  if (cmd.kind === "error") return `⚠ ${cmd.message}`;
  try {
    return executeRouteCommand(cmd, { surface, hostSessionId: sessionId, cwd, env }).text;
  } catch (err) {
    return `⚠ ${err.message}`;
  }
}

// Same-turn de-duplication. AGY may call PreInvocation several times for one
// user turn; only the first call may act. Hosts number invocations from 0 or
// from 1, so:
//   invocationNum > 1                                  → repeat, skip
//   invocationNum === 1 and this (conversation, input)  → repeat of a turn
//     was already seen at invocationNum === 0             that started at 0
//   no invocationNum: same input + same initialNumSteps → repeat
function isRepeatAgyInvocation({ conversationId, lastUserInput, invocationNum, initialNumSteps }, env) {
  if (invocationNum !== null && invocationNum > 1) return true;
  if (!conversationId) return false;
  const turns = readAgyTurns(env);
  const prev = turns[conversationId];
  const sameInput = Boolean(prev) && prev.lastUserInput === lastUserInput;
  if (invocationNum === 1 && sameInput && prev.invocationNum === 0) return true;
  if (
    sameInput &&
    prev.invocationNum === invocationNum &&
    initialNumSteps !== null &&
    prev.initialNumSteps === initialNumSteps
  ) {
    return true;
  }
  turns[conversationId] = {
    lastUserInput,
    invocationNum,
    initialNumSteps,
    ts: Date.now(),
  };
  writeAgyTurns(turns, env);
  return false;
}

export function handleAgyHook(payload = {}, { env = process.env } = {}) {
  if (isNestedSubprocess(env)) {
    return {};
  }

  const cwd = extractHostCwd(payload) || process.cwd();
  const lastUserInput = typeof payload.lastUserInput === "string" ? payload.lastUserInput : "";
  const conversationId = extractHostSessionId(payload);
  const invocationNum =
    typeof payload.invocationNum === "number" ? payload.invocationNum : null;
  const initialNumSteps =
    typeof payload.initialNumSteps === "number" ? payload.initialNumSteps : null;

  if (!lastUserInput.trim()) {
    return {};
  }

  // De-duplicate before anything else, route commands included, so a command
  // is never executed twice in one turn.
  if (isRepeatAgyInvocation({ conversationId, lastUserInput, invocationNum, initialNumSteps }, env)) {
    return {};
  }

  const routeCmd = parseRouteCommand(lastUserInput, { env });
  if (routeCmd) {
    // Bare /route (and /route pick): open Option 2 interactive picker directly.
    if (routeCmd.kind === "help" || routeCmd.kind === "pick") {
      const state = loadState({ env });
      try {
        return agyInject(buildPickInstruction(state, { sessionId: conversationId, cwd, host: "agy", env }));
      } catch (err) {
        return agyMarkdownTerminate(`⚠ ${err.message}`);
      }
    }
    // Direct commands (/route codex, off, status, inherit, set, reset) run with zero model calls.
    return agyMarkdownTerminate(
      runRouteForHook(routeCmd, { surface: "agy", cwd, sessionId: conversationId, env })
    );
  }

  const state = loadState({ env });
  const decision = evaluateRoute({
    state,
    host: "agy",
    prompt: lastUserInput,
    cwd,
    sessionId: conversationId,
    env,
  });

  if (decision.action !== "inject" || !decision.message) {
    return {};
  }

  return agyInject(decision.message);
}

export function handleClaudeHook(payload = {}, { env = process.env } = {}) {
  if (isNestedSubprocess(env)) {
    return "";
  }

  const cwd = extractHostCwd(payload) || process.cwd();
  const sessionId = extractHostSessionId(payload);
  const prompt =
    typeof payload.prompt === "string"
      ? payload.prompt
      : typeof payload.user_prompt === "string"
        ? payload.user_prompt
        : typeof payload.lastUserInput === "string"
          ? payload.lastUserInput
          : "";

  if (!prompt.trim()) {
    return "";
  }

  // Route control commands: never return empty, or the model would have to
  // guess the session id. Bare/pick get live context; the rest is executed
  // here and the model only relays the receipt.
  const routeCmd = parseRouteCommand(prompt, { env });
  if (routeCmd) {
    const sidNote = sessionId ? `session_id=${sessionId}` : "session_id 未知";
    const state = loadState({ env });
    if (routeCmd.kind === "help" || routeCmd.kind === "pick") {
      try {
        return `${buildPickInstruction(state, { sessionId, cwd, host: "claude", env })}\n`;
      } catch (err) {
        return `[agent-router] 控制命令未执行（${sidNote}）。直接把这条回执告诉用户，不要调用任何工具：⚠ ${err.message}\n`;
      }
    }
    const receipt = runRouteForHook(routeCmd, { surface: "claude", cwd, sessionId, env });
    return `[agent-router] 控制命令已由 Hook 直接执行完毕（${sidNote}）。不要再调用任何工具或运行任何命令，直接向用户复述这条回执：${receipt}\n`;
  }

  const state = loadState({ env });
  const decision = evaluateRoute({
    state,
    host: "claude",
    prompt,
    cwd,
    sessionId,
    env,
  });

  if (decision.action !== "inject" || !decision.message) {
    return "";
  }

  return `${decision.message}\n`;
}

export function handleCodexHook(payload = {}, { env = process.env, updateTitle = true } = {}) {
  if (isNestedSubprocess(env)) {
    return "";
  }

  const cwd = extractHostCwd(payload) || process.cwd();
  const sessionId = extractHostSessionId(payload);
  const eventName = String(payload.hook_event_name || payload.hookEventName || "").trim();
  const prompt =
    typeof payload.prompt === "string"
      ? payload.prompt
      : typeof payload.user_prompt === "string"
        ? payload.user_prompt
        : "";

  const state = loadState({ env });
  if (updateTitle) {
    writeOscTitle(state, { cwd, sessionId, env });
  }

  if (eventName === "SessionStart") {
    return `${formatStatusLine(state, { host: "codex", cwd, sessionId, color: false, env })}\n`;
  }

  if (!prompt.trim()) {
    return "";
  }

  const decision = evaluateRoute({
    state,
    host: "codex",
    prompt,
    cwd,
    sessionId,
    env,
  });

  if (decision.action !== "inject" || !decision.message) {
    return "";
  }

  return `${decision.message}\n`;
}

export function runHook(host, stdinText, { env = process.env, updateTitle = true } = {}) {
  let payload = {};
  if (stdinText && stdinText.trim()) {
    try {
      const parsed = JSON.parse(stdinText);
      if (parsed && typeof parsed === "object") {
        payload = parsed;
      }
    } catch {
      payload = {};
    }
  }

  if (host === "agy") {
    const out = handleAgyHook(payload, { env });
    return `${JSON.stringify(out)}\n`;
  }
  if (host === "claude") {
    return handleClaudeHook(payload, { env });
  }
  if (host === "codex") {
    return handleCodexHook(payload, { env, updateTitle });
  }
  throw new Error(`Unsupported hook host "${host}". Expected agy, claude, or codex.`);
}
