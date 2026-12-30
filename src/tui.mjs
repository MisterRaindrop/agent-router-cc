// Interactive terminal picker.
//
// Every keystroke only edits an in-memory draft. Nothing touches state.json
// until the user saves (Enter on the root list or "✓ 启用 … 并保存退出");
// Esc / q on the root list and Ctrl-C discard the draft with zero writes.
// The draft logic (createTuiModel / handleTuiKey / commitTuiDraft) is pure and
// tested without a terminal; runTui only wires it to stdin/stdout.
import {
  discoverCatalog,
  getEffortOptions,
  getSelectableModels,
} from "./catalog.mjs";
import {
  applyRouteChange,
  loadState,
  normalizeCwd,
  normalizeSessionKey,
  resolveEffectiveConfig,
} from "./state.mjs";
import {
  formatBadge,
  formatModelDisplay,
  formatStatusLine,
  writeOscTitle,
} from "./statusline.mjs";

const A = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
  green: "\x1b[32m",
  gray: "\x1b[90m",
  white: "\x1b[97m",
  bgSel: "\x1b[48;5;237m",
  altOn: "\x1b[?1049h",
  altOff: "\x1b[?1049l",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  pasteOn: "\x1b[?2004h",
  pasteOff: "\x1b[?2004l",
  clear: "\x1b[2J\x1b[H",
};

const TARGET_ITEMS = [
  { id: "codex", label: "Codex", color: A.cyan },
  { id: "claude", label: "Claude", color: A.yellow },
];

const SCOPE_LABEL = {
  session: "session (当前会话)",
  global: "global (全局默认)",
  workspace: "workspace (当前目录)",
};

function modeToSelectedSet(mode) {
  const selected = new Set();
  if (mode === "codex" || mode === "codex+claude") selected.add("codex");
  if (mode === "claude" || mode === "codex+claude") selected.add("claude");
  return selected;
}

function selectedSetToMode(selected) {
  const hasCodex = selected.has("codex");
  const hasClaude = selected.has("claude");
  if (hasCodex && hasClaude) return "codex+claude";
  if (hasCodex) return "codex";
  if (hasClaude) return "claude";
  return "off";
}

function cycleValue(list, current, delta) {
  const idx = list.indexOf(current);
  if (idx === -1) return list[0];
  return list[(idx + delta + list.length) % list.length];
}

function renderPills(options, activeValue, activeColor, labelFn = (x) => x) {
  return options
    .map((opt) => {
      const text = labelFn(opt);
      return opt === activeValue
        ? `${A.bold}${activeColor}[${text}]${A.reset}`
        : `${A.dim} ${text} ${A.reset}`;
    })
    .join(" ");
}

function tuiEffortOptions(model, target) {
  const opts = getEffortOptions(target, model.draft[target].model, model.liveCatalog);
  const current = model.draft[target].effort;
  if (current && !opts.includes(current)) {
    return [...opts, current];
  }
  return opts;
}

function getSubRows(target) {
  const label = target === "codex" ? "Codex" : "Claude";
  return [
    { kind: "model", target, label: "Model   " },
    { kind: "effort", target, label: "Effort  " },
    { kind: "fast", target, label: "Fast    " },
    { kind: "back", label: `← 返回目标端列表（继续勾选/配置其他端）` },
    { kind: "done", label: `✓ 启用 ${label} 并保存退出` },
  ];
}

// Strip bracketed-paste markers and control characters from pasted text.
function printable(text) {
  return String(text)
    .replace(/\x1b\[20[01]~/g, "")
    .replace(/[\x00-\x1f\x7f]/g, "");
}

export function parseKey(buf) {
  const s = Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf);
  if (s === "\x03") return { name: "ctrl-c" };
  if (s === "\r" || s === "\n") return { name: "enter" };
  if (s === "\x1b") return { name: "escape" };
  if (s === "\x7f" || s === "\b") return { name: "backspace" };
  if (s === " ") return { name: "space" };
  if (s === "\x1b[A") return { name: "up" };
  if (s === "\x1b[B") return { name: "down" };
  if (s === "\x1b[C") return { name: "right" };
  if (s === "\x1b[D") return { name: "left" };
  if (s.length === 1 && s >= " " && s <= "~") return { name: "char", char: s };
  // Anything longer that carries printable text is a paste (bracketed or not).
  const text = printable(s);
  if (text) return { name: "text", text };
  return { name: "unknown", raw: s };
}

export function createTuiModel(
  state,
  { cwd = process.cwd(), sessionId = null, env = process.env, catalog = null } = {}
) {
  const liveCatalog = catalog || discoverCatalog({ env });
  const sid = normalizeSessionKey(sessionId);
  const effective = resolveEffectiveConfig(state, { sessionId: sid, cwd });
  const scopes = sid ? ["session", "global", "workspace"] : ["global", "workspace"];
  const scope = sid ? "session" : effective.scope === "workspace" ? "workspace" : "global";
  return {
    cwd,
    sessionId: sid,
    base: state,
    liveCatalog,
    scopes,
    initialScope: scope,
    scope,
    initialMode: effective.mode,
    initialPolicy: effective.policy,
    policy: effective.policy,
    policyDirty: false,
    selected: modeToSelectedSet(effective.mode),
    draft: { codex: { ...effective.codex }, claude: { ...effective.claude } },
    dirty: { codex: new Set(), claude: new Set() },
    catalog: {
      codexModels: getSelectableModels("codex", state, liveCatalog),
      claudeModels: getSelectableModels("claude", state, liveCatalog),
    },
    view: "root",
    rootCursor: 0,
    subCursor: 0,
    customInput: null,
    notice: "",
  };
}

function setDraft(model, target, field, value) {
  model.draft[target][field] = value;
  model.dirty[target].add(field);
}

// Apply one key to the draft. Returns "continue" | "save" | "cancel".
export function handleTuiKey(model, key) {
  model.notice = "";

  if (key.name === "ctrl-c") return "cancel";

  if (model.customInput) {
    const input = model.customInput;
    if (key.name === "escape") {
      model.customInput = null;
      return "continue";
    }
    if (key.name === "enter") {
      const modelId = input.value.trim();
      if (modelId) {
        setDraft(model, input.target, "model", modelId);
        const list = model.catalog[`${input.target}Models`];
        if (!list.includes(modelId)) list.push(modelId);
        model.notice = `已暂存自定义模型：${modelId}（保存后生效）`;
      }
      model.customInput = null;
      return "continue";
    }
    if (key.name === "backspace") {
      input.value = input.value.slice(0, -1);
      return "continue";
    }
    if (key.name === "char") {
      input.value += key.char;
      return "continue";
    }
    if (key.name === "space") {
      input.value += " ";
      return "continue";
    }
    if (key.name === "text") {
      input.value += key.text;
      return "continue";
    }
    return "continue";
  }

  const rootRowCount = TARGET_ITEMS.length + 2;

  if (model.view === "root") {
    if (key.name === "escape" || (key.name === "char" && key.char === "q")) {
      return "cancel";
    }
    if (key.name === "up" || (key.name === "char" && key.char === "k")) {
      model.rootCursor = (model.rootCursor - 1 + rootRowCount) % rootRowCount;
      return "continue";
    }
    if (key.name === "down" || (key.name === "char" && key.char === "j")) {
      model.rootCursor = (model.rootCursor + 1) % rootRowCount;
      return "continue";
    }
    if (key.name === "char" && (key.char === "x" || key.char === "0")) {
      model.selected.clear();
      model.notice = "已清空所有勾选（按 Enter 保存为 OFF）";
      return "continue";
    }
    if (key.name === "char" && key.char === "w") {
      model.scope = cycleValue(model.scopes, model.scope, 1);
      model.notice = `作用域切换为 ${SCOPE_LABEL[model.scope]}`;
      return "continue";
    }
    if (key.name === "char" && key.char === "p") {
      model.policy = model.policy === "execute" ? "always" : "execute";
      model.policyDirty = true;
      model.notice =
        model.policy === "execute"
          ? "触发策略切换为 exec（讨论/规划留本端，仅正式执行时委派）"
          : "触发策略切换为 always（每轮全部委派）";
      return "continue";
    }
    if (key.name === "right" || (key.name === "char" && key.char === "e")) {
      if (model.rootCursor < TARGET_ITEMS.length) {
        model.view = TARGET_ITEMS[model.rootCursor].id;
        model.subCursor = 0;
      }
      return "continue";
    }
    if (key.name === "space") {
      if (model.rootCursor < TARGET_ITEMS.length) {
        const id = TARGET_ITEMS[model.rootCursor].id;
        if (model.selected.has(id)) model.selected.delete(id);
        else model.selected.add(id);
        return "continue";
      }
      if (model.rootCursor === TARGET_ITEMS.length) {
        model.selected.clear();
        return "continue";
      }
      return "save";
    }
    if (key.name === "enter") {
      if (model.rootCursor === TARGET_ITEMS.length) {
        model.selected.clear();
      }
      return "save";
    }
    return "continue";
  }

  // Level 2: one provider's parameters
  const target = model.view;
  const rows = getSubRows(target);
  const activeRow = rows[model.subCursor];

  if (key.name === "escape" || (key.name === "char" && key.char === "b")) {
    model.view = "root";
    return "continue";
  }
  if (key.name === "up" || (key.name === "char" && key.char === "k")) {
    model.subCursor = (model.subCursor - 1 + rows.length) % rows.length;
    return "continue";
  }
  if (key.name === "down" || (key.name === "char" && key.char === "j")) {
    model.subCursor = (model.subCursor + 1) % rows.length;
    return "continue";
  }

  if (activeRow.kind === "model") {
    if ((key.name === "char" && key.char === "c") || key.name === "enter") {
      model.customInput = { target, value: "" };
      return "continue";
    }
    if (key.name === "left" || key.name === "right") {
      const models = model.catalog[`${target}Models`];
      const nextModel = cycleValue(models, model.draft[target].model, key.name === "right" ? 1 : -1);
      setDraft(model, target, "model", nextModel);
      return "continue";
    }
  } else if (activeRow.kind === "effort") {
    if (key.name === "left" || key.name === "right" || key.name === "space") {
      const delta = key.name === "left" ? -1 : 1;
      const efforts = tuiEffortOptions(model, target);
      setDraft(model, target, "effort", cycleValue(efforts, model.draft[target].effort, delta));
      return "continue";
    }
  } else if (activeRow.kind === "fast") {
    if (["left", "right", "space", "enter"].includes(key.name)) {
      setDraft(model, target, "fast", !model.draft[target].fast);
      return "continue";
    }
  } else if (activeRow.kind === "back") {
    if (["enter", "space", "left"].includes(key.name)) {
      model.view = "root";
      return "continue";
    }
  } else if (activeRow.kind === "done") {
    if (key.name === "enter" || key.name === "space") {
      model.selected.add(target);
      return "save";
    }
    if (key.name === "left") {
      model.view = "root";
      return "continue";
    }
  }
  return "continue";
}

// What saving the draft would write, as one applyRouteChange() call.
// Only touched provider fields are sent (so a session keeps inheriting the
// rest from global); the mode is sent if it changed or the scope was changed.
export function buildTuiChange(model) {
  const mode = selectedSetToMode(model.selected);
  const change = {
    scope: model.scope,
    sessionId: model.scope === "session" ? model.sessionId : null,
    cwd: model.cwd,
  };
  if (mode !== model.initialMode || model.scope !== model.initialScope) {
    change.mode = mode;
  }
  if (model.policyDirty && model.policy !== model.initialPolicy) {
    change.policy = model.policy;
  }
  for (const target of ["codex", "claude"]) {
    const patch = {};
    for (const field of model.dirty[target]) patch[field] = model.draft[target][field];
    if (Object.keys(patch).length > 0) change[target] = patch;
  }
  if (model.scope === "workspace" && (change.codex || change.claude || change.policy)) {
    throw new Error("目录作用域只覆盖模式，不能保存策略/模型/深度/Fast；按 w 切到会话或全局作用域再保存。");
  }
  return change;
}

export function commitTuiDraft(model, { env = process.env } = {}) {
  const change = buildTuiChange(model);
  const hasWrite = change.mode !== undefined || change.policy !== undefined || change.codex || change.claude;
  if (!hasWrite) return loadState({ env, createIfMissing: false, catalog: model.liveCatalog });
  return applyRouteChange(change, { env, catalog: model.liveCatalog });
}

// The state the bottom bar would show after saving (for preview only).
function previewState(model) {
  const mode = selectedSetToMode(model.selected);
  const s = structuredClone(model.base);
  const patch = (target) => {
    const out = {};
    for (const f of model.dirty[target]) out[f] = model.draft[target][f];
    return out;
  };
  if (model.scope === "session") {
    const conv = s.conversations[model.sessionId] || { mode: null, policy: null, codex: null, claude: null, sessions: {} };
    conv.mode = mode;
    if (model.policyDirty) conv.policy = model.policy;
    conv.codex = { ...(conv.codex || {}), ...patch("codex") };
    conv.claude = { ...(conv.claude || {}), ...patch("claude") };
    s.conversations[model.sessionId] = conv;
  } else if (model.scope === "workspace") {
    const key = normalizeCwd(model.cwd);
    s.workspaces[key] = { ...(s.workspaces[key] || { sessions: {} }), mode };
  } else {
    s.mode = mode;
    if (model.policyDirty) s.policy = model.policy;
    s.codex = { ...s.codex, ...patch("codex") };
    s.claude = { ...s.claude, ...patch("claude") };
    if (model.sessionId && s.conversations[model.sessionId]) {
      // global preview: show the global layer itself
      delete s.conversations[model.sessionId];
    }
  }
  return s;
}

export function renderTui(model) {
  const lines = [];
  const pendingMode = selectedSetToMode(model.selected);
  const dirtyCount = model.dirty.codex.size + model.dirty.claude.size;
  const changed =
    dirtyCount > 0 ||
    pendingMode !== model.initialMode ||
    model.scope !== model.initialScope ||
    (model.policyDirty && model.policy !== model.initialPolicy);
  const policyDesc = model.policy === "execute" ? "exec (仅执行委派)" : "always (每轮委派)";

  lines.push(
    `${A.bold}${A.white}⚡ Agent Router${A.reset}  ${A.dim}scope:${A.reset} ${A.green}${SCOPE_LABEL[model.scope]}${A.reset}  ${A.dim}policy:${A.reset} ${A.cyan}${policyDesc}${A.reset}` +
      (model.sessionId ? `  ${A.dim}session: ${model.sessionId}${A.reset}` : "") +
      (changed ? `  ${A.yellow}● 未保存${A.reset}` : "")
  );
  const preview = previewState(model);
  lines.push(
    `${A.dim}预览底栏:${A.reset} ${formatStatusLine(preview, {
      cwd: model.cwd,
      sessionId: model.scope === "global" ? null : model.sessionId,
      color: true,
      catalog: model.liveCatalog,
    })}`
  );
  lines.push(`${A.dim}${"─".repeat(68)}${A.reset}`);

  if (model.view === "root") {
    lines.push(`${A.bold}勾选要启用的目标端（可多选，全不勾即 OFF）${A.reset}`);
    lines.push(
      `${A.dim}(Space 勾选/取消 · → 或 e 钻入调参 · p 切 exec/always · w 切作用域 · Enter 保存 · Esc/q 放弃)${A.reset}`
    );
    lines.push("");

    TARGET_ITEMS.forEach((item, idx) => {
      const isCursor = idx === model.rootCursor;
      const isChecked = model.selected.has(item.id);
      const pointer = isCursor ? `${A.bold}${A.white}❯${A.reset}` : " ";
      const box = isChecked ? `${A.bold}${item.color}[✓]${A.reset}` : `${A.dim}[ ]${A.reset}`;
      const nameStr = `${isCursor ? A.bold : ""}${item.color}${item.label.padEnd(10)}${A.reset}`;
      const badge = `${item.color}${formatBadge(item.id, model.draft[item.id], { catalog: model.liveCatalog })}${A.reset}`;
      const hint = `${A.dim}[→ 调模型/深度/Fast]${A.reset}`;
      const rowBg = isCursor ? A.bgSel : "";
      lines.push(`${rowBg} ${pointer} ${box} ${nameStr} ${badge}  ${hint} ${A.reset}`);
    });

    const isOffRow = model.rootCursor === TARGET_ITEMS.length;
    const offPointer = isOffRow ? `${A.bold}${A.white}❯${A.reset}` : " ";
    const offBg = isOffRow ? A.bgSel : "";
    const offBox = pendingMode === "off" ? `${A.bold}${A.gray}[✓]${A.reset}` : `${A.dim}[ ]${A.reset}`;
    lines.push(
      `${offBg} ${offPointer} ${offBox} ${A.gray}${"Off".padEnd(10)}${A.reset} ${A.dim}清空所有勾选，走当前主模型原生${A.reset} ${A.reset}`
    );

    lines.push("");
    const isSaveRow = model.rootCursor === TARGET_ITEMS.length + 1;
    const savePointer = isSaveRow ? `${A.bold}${A.white}❯${A.reset}` : " ";
    const saveBg = isSaveRow ? A.bgSel : "";
    lines.push(
      `${saveBg} ${savePointer} ${A.bold}${A.green}✓ 保存当前勾选 (${pendingMode.toUpperCase()}) 并退出${A.reset} ${A.reset}`
    );
  } else {
    const target = model.view;
    const titleColor = target === "codex" ? A.cyan : A.yellow;
    const titleName = target === "codex" ? "Codex" : "Claude";
    lines.push(`${A.dim}⚡ Router ›${A.reset} ${A.bold}${titleColor}${titleName} 参数配置${A.reset}`);
    lines.push(
      `${A.dim}(↑↓ 切换项 · ←→ 调值 · Space 切 Fast · c 手输/粘贴自定义模型 · Esc 返回勾选列表；均为草稿，保存才写入)${A.reset}`
    );
    lines.push("");

    getSubRows(target).forEach((row, idx) => {
      const isCursor = idx === model.subCursor;
      const pointer = isCursor ? `${A.bold}${A.white}❯${A.reset}` : " ";
      const rowBg = isCursor ? A.bgSel : "";
      const cfg = model.draft[target];

      if (row.kind === "model") {
        const models = model.catalog[`${target}Models`];
        const isEditing = model.customInput && model.customInput.target === target;
        const val = isEditing
          ? `${A.bold}${A.white}${model.customInput.value}█${A.reset} ${A.dim}(Enter 确认 / Esc 取消)${A.reset}`
          : `${renderPills(models, cfg.model, titleColor, (m) =>
              formatModelDisplay(target, m, { catalog: model.liveCatalog, short: false })
            )}  ${A.dim}[c 自定义]${A.reset}`;
        lines.push(`${rowBg} ${pointer} ${A.bold}${row.label}${A.reset} ${val} ${A.reset}`);
      } else if (row.kind === "effort") {
        const efforts = tuiEffortOptions(model, target);
        lines.push(
          `${rowBg} ${pointer} ${A.bold}${row.label}${A.reset} ${renderPills(efforts, cfg.effort, titleColor)} ${A.reset}`
        );
      } else if (row.kind === "fast") {
        const fastView = cfg.fast
          ? `${A.bold}${A.green}[⚡ ON]${A.reset}  ${A.dim}OFF${A.reset}`
          : `${A.dim}⚡ ON${A.reset}  ${A.bold}${A.white}[OFF]${A.reset}`;
        lines.push(`${rowBg} ${pointer} ${A.bold}${row.label}${A.reset} ${fastView} ${A.reset}`);
      } else if (row.kind === "back") {
        lines.push("");
        lines.push(`${rowBg} ${pointer} ${A.white}${row.label}${A.reset} ${A.reset}`);
      } else if (row.kind === "done") {
        lines.push(`${rowBg} ${pointer} ${A.bold}${A.green}${row.label}${A.reset} ${A.reset}`);
      }
    });
  }

  if (model.notice) {
    lines.push("");
    lines.push(`${A.green}${model.notice}${A.reset}`);
  }

  return `${A.clear}${lines.join("\n")}\n`;
}

export async function runTui({
  cwd = process.cwd(),
  env = process.env,
  sessionId = null,
  stdin = process.stdin,
  stdout = process.stdout,
} = {}) {
  if (!stdin.isTTY || !stdout.isTTY) {
    process.stderr.write(
      "agent-router ui requires an interactive TTY.\n" +
        "Use CLI commands instead:\n" +
        "  agent-router use <off|codex|claude|codex+claude|inherit> [--session <id> | --global]\n" +
        "  agent-router set <codex|claude> --model <id> --effort <level> --fast <on|off>\n"
    );
    return 1;
  }

  // Reading must not create state.json: cancelling has to leave disk untouched.
  const model = createTuiModel(loadState({ env, createIfMissing: false }), { cwd, sessionId, env });

  let restored = false;
  const restoreTerminal = () => {
    if (restored) return;
    restored = true;
    try {
      stdin.setRawMode(false);
    } catch {
      // ignore
    }
    try {
      stdin.pause();
    } catch {
      // ignore
    }
    try {
      stdout.write(`${A.pasteOff}${A.showCursor}${A.altOff}`);
    } catch {
      // ignore
    }
  };
  // Last-resort guard: whatever happens, never leave the terminal in raw mode
  // or on the alternate screen.
  process.on("exit", restoreTerminal);

  return new Promise((resolve) => {
    let finished = false;
    const onSignal = () => finish(0, null);
    const onEnd = () => finish(0, null);
    const finish = (code, message) => {
      if (finished) return;
      finished = true;
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      process.off("SIGTERM", onSignal);
      process.off("SIGHUP", onSignal);
      restoreTerminal();
      process.off("exit", restoreTerminal);
      if (message) stdout.write(message);
      resolve(code);
    };
    stdin.on("end", onEnd);
    process.on("SIGTERM", onSignal);
    process.on("SIGHUP", onSignal);

    const onData = (buf) => {
      try {
        const action = handleTuiKey(model, parseKey(buf));
        if (action === "cancel") {
          finish(0, `${A.dim}已放弃修改，未写入任何配置。${A.reset}\n`);
          return;
        }
        if (action === "save") {
          let saved;
          try {
            saved = commitTuiDraft(model, { env });
          } catch (err) {
            model.notice = `⚠ ${err.message}`;
            stdout.write(renderTui(model));
            return;
          }
          const viewSession = model.scope === "global" ? null : model.sessionId;
          writeOscTitle(saved, { cwd, sessionId: viewSession, stdout, stdin, env, catalog: model.liveCatalog });
          finish(
            0,
            `${formatStatusLine(saved, { cwd, sessionId: model.sessionId, color: true, env, catalog: model.liveCatalog })}\n`
          );
          return;
        }
        stdout.write(renderTui(model));
      } catch (err) {
        finish(1, `agent-router ui error: ${err?.message || err}\n`);
      }
    };

    try {
      stdout.write(`${A.altOn}${A.hideCursor}${A.pasteOn}`);
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", onData);
      stdout.write(renderTui(model));
    } catch (err) {
      finish(1, `agent-router ui error: ${err?.message || err}\n`);
    }
  });
}
