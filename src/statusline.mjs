import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { discoverCatalog, resolveTargetModel } from "./catalog.mjs";
import { resolveEffectiveConfig } from "./state.mjs";

const SAFE_STATUS_LINE_WIDTH = 90;

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
  gray: "\x1b[90m",
  green: "\x1b[32m",
};

function paint(text, code, color) {
  if (!color) return text;
  return `${code}${text}${ANSI.reset}`;
}

export function shortClaudeModel(model) {
  return String(model || "").replace(/^claude-/, "");
}

export function formatModelDisplay(
  target,
  configuredModel,
  { catalog = null, env = process.env, short = true } = {}
) {
  const live = catalog || discoverCatalog({ env });
  const info = resolveTargetModel(target, configuredModel, live);
  const render = (name) => (short && target === "claude" ? shortClaudeModel(name) : name);
  if (info.isAuto) {
    return info.resolved ? `auto→${render(info.resolved)}` : "auto";
  }
  return render(info.configured);
}

export function formatBadge(target, cfg, { catalog = null, env = process.env } = {}) {
  const model = formatModelDisplay(target, cfg.model, { catalog, env, short: true });
  return `${model} · ${cfg.effort}${cfg.fast ? " · fast" : ""}`;
}

export function formatCompactBadge(target, cfg, { catalog = null, env = process.env } = {}) {
  const model = formatModelDisplay(target, cfg.model, { catalog, env, short: true });
  return `${model}·${cfg.effort}${cfg.fast ? "·fast" : ""}`;
}

export function formatStatusLine(
  state,
  { host = null, cwd = process.cwd(), sessionId = null, color = true, env = process.env, catalog = null } = {}
) {
  const live = catalog || discoverCatalog({ env });
  const { mode, policy, scope, codex, claude } = resolveEffectiveConfig(state, { sessionId, cwd });
  const scopeSuffix =
    scope === "workspace"
      ? ` ${paint("[ws]", ANSI.dim, color)}`
      : scope === "session"
        ? ` ${paint("[session]", ANSI.dim, color)}`
        : "";
  const policySuffix =
    policy === "always"
      ? ` ${paint("[all]", ANSI.dim, color)}`
      : ` ${paint("[exec]", ANSI.dim, color)}`;

  if (mode === "off") {
    return `${paint("○ Router: OFF", ANSI.gray, color)}${scopeSuffix}`;
  }

  if (mode === "codex") {
    const selfNote = host === "codex" ? " (本端)" : "";
    const label = paint(`⚡ Router: Codex${selfNote}`, `${ANSI.bold}${ANSI.cyan}`, color);
    const badge = paint(` · ${formatBadge("codex", codex, { catalog: live, env })}`, ANSI.cyan, color);
    return `${label}${badge}${policySuffix}${scopeSuffix}`;
  }

  if (mode === "claude") {
    const selfNote = host === "claude" ? " (本端)" : "";
    const label = paint(`⚡ Router: Claude${selfNote}`, `${ANSI.bold}${ANSI.yellow}`, color);
    const badge = paint(` · ${formatBadge("claude", claude, { catalog: live, env })}`, ANSI.yellow, color);
    return `${label}${badge}${policySuffix}${scopeSuffix}`;
  }

  const label = paint("⚡ Router:", `${ANSI.bold}${ANSI.magenta}`, color);
  const codexPart = paint(
    ` Codex (${formatCompactBadge("codex", codex, { catalog: live, env })})`,
    ANSI.cyan,
    color
  );
  const plus = paint(" + ", ANSI.magenta, color);
  const claudePart = paint(
    `Claude (${formatCompactBadge("claude", claude, { catalog: live, env })})`,
    ANSI.yellow,
    color
  );
  return `${label}${codexPart}${plus}${claudePart}${policySuffix}${scopeSuffix}`;
}

function isWideCodePoint(codePoint) {
  // East Asian wide and fullwidth ranges used in terminal text.
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff01 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1b000 && codePoint <= 0x1b2ff) ||
    (codePoint >= 0x1f200 && codePoint <= 0x1f251) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

function visibleWidth(line) {
  let width = 0;
  const segments = new Intl.Segmenter().segment(stripVTControlCharacters(line));
  for (const { segment } of segments) {
    if (segment === "\t") {
      width += 8 - (width % 8);
    } else if (!/^[\p{Control}\p{Format}\p{Mark}]+$/u.test(segment)) {
      const emoji = /\p{Emoji_Presentation}|\uFE0F|\u20E3/u.test(segment);
      width += emoji || isWideCodePoint(segment.codePointAt(0)) ? 2 : 1;
    }
  }
  return width;
}

function readStatusLine(command, input) {
  const { stdout } = spawnSync("sh", ["-c", command], {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
  });
  return (stdout ?? "").replace(/\r?\n$/, "");
}

export function runStatusLineWrapper(originalCommand, routerCommand) {
  const input = fs.readFileSync(0);
  const original = readStatusLine(originalCommand, input);
  const router = readStatusLine(routerCommand, input);
  if (!original || !router) {
    const output = original || router;
    if (output) process.stdout.write(`${output}\n`);
    return;
  }

  const columns = process.stdout.columns || Number(process.env.COLUMNS);
  const safeWidth = columns > 0 ? Math.min(SAFE_STATUS_LINE_WIDTH, columns) : SAFE_STATUS_LINE_WIDTH;
  const combined = `${original} │ ${router}`;
  const output = /[\r\n]/.test(combined) || visibleWidth(combined) > safeWidth
    ? `${original}\n${router}`
    : combined;
  process.stdout.write(`${output}\n`);
}

export function formatMarkdownStatus(
  state,
  { host = null, cwd = process.cwd(), sessionId = null, prefix = "✓", env = process.env, catalog = null } = {}
) {
  const live = catalog || discoverCatalog({ env });
  const { mode, scope, codex, claude } = resolveEffectiveConfig(state, { sessionId, cwd });
  const scopeTag =
    scope === "session"
      ? " *(当前会话)*"
      : scope === "workspace"
        ? " *(当前目录)*"
        : " *(全局)*";

  if (mode === "off") {
    return `${prefix} Router → **OFF** (原生主模型)${scopeTag}`;
  }
  if (mode === "codex") {
    const selfNote = host === "codex" ? " (本端直出)" : "";
    const fastPart = codex.fast ? " · `fast`" : "";
    const m = formatModelDisplay("codex", codex.model, { catalog: live, env, short: false });
    return `${prefix} Router → **Codex**${selfNote} (\`${m}\` · \`${codex.effort}\`${fastPart})${scopeTag}`;
  }
  if (mode === "claude") {
    const selfNote = host === "claude" ? " (本端直出)" : "";
    const fastPart = claude.fast ? " · `fast`" : "";
    const m = formatModelDisplay("claude", claude.model, { catalog: live, env, short: true });
    return `${prefix} Router → **Claude**${selfNote} (\`${m}\` · \`${claude.effort}\`${fastPart})${scopeTag}`;
  }
  return `${prefix} Router → **Codex + Claude** (Codex: \`${formatCompactBadge("codex", codex, { catalog: live, env })}\` + Claude: \`${formatCompactBadge("claude", claude, { catalog: live, env })}\`)${scopeTag}`;
}

export function formatOscTitle(
  state,
  { cwd = process.cwd(), sessionId = null, env = process.env, catalog = null } = {}
) {
  const live = catalog || discoverCatalog({ env });
  const { mode, codex, claude } = resolveEffectiveConfig(state, { sessionId, cwd });
  if (mode === "off") {
    return "\x1b]0;[○ Router: OFF]\x07";
  }
  if (mode === "codex") {
    return `\x1b]0;[⚡ Codex] ${formatCompactBadge("codex", codex, { catalog: live, env })}\x07`;
  }
  if (mode === "claude") {
    return `\x1b]0;[⚡ Claude] ${formatCompactBadge("claude", claude, { catalog: live, env })}\x07`;
  }
  return `\x1b]0;[⚡ Codex+Claude] ${formatCompactBadge("codex", codex, { catalog: live, env })} + ${formatCompactBadge("claude", claude, { catalog: live, env })}\x07`;
}

// Only when we are attached to a real interactive terminal: a hook or a
// delegated subprocess (pipes on stdin/stdout) must not paint the title of
// whatever terminal happens to own /dev/tty.
export function writeOscTitle(
  state,
  { cwd = process.cwd(), sessionId = null, stdout = process.stdout, stdin = process.stdin, env = process.env, catalog = null } = {}
) {
  if (!stdout?.isTTY || !stdin?.isTTY) return false;
  const seq = formatOscTitle(state, { cwd, sessionId, env, catalog });
  try {
    const fd = fs.openSync("/dev/tty", "w");
    try {
      fs.writeSync(fd, seq);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}
