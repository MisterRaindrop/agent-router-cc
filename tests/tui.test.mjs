import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getStatePath, loadState, resolveEffectiveConfig, setMode } from "../src/state.mjs";
import { commitTuiDraft, createTuiModel, handleTuiKey, parseKey, renderTui } from "../src/tui.mjs";

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-tui-"));
  const env = { ...process.env, HOME: dir, AGENT_ROUTER_HOME: dir, AGENT_ROUTER_NO_AUTO_UPDATE: "1" };
  delete env.CODEX_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  return { dir, env };
}

function press(model, ...keys) {
  let action = "continue";
  for (const k of keys) {
    action = handleTuiKey(model, typeof k === "string" ? parseKey(k) : k);
    renderTui(model); // rendering must work in every intermediate state
    if (action !== "continue") return action;
  }
  return action;
}

const RIGHT = "\x1b[C";
const DOWN = "\x1b[B";
const ESC = "\x1b";
const ENTER = "\r";

test("TUI edits are a draft: Esc on the root list discards everything with zero writes", () => {
  const { dir, env } = makeEnv();
  try {
    // no state.json yet: even reading must not create it
    const model = createTuiModel(loadState({ env, createIfMissing: false }), { cwd: dir, env });
    assert.equal(press(model, " ", RIGHT, RIGHT, DOWN, RIGHT, DOWN, " ", ESC), "continue");
    assert.equal(model.view, "root");
    assert.equal(model.draft.codex.model, "gpt-6.3-astra");
    assert.equal(model.draft.codex.fast, true);
    assert.equal(fs.existsSync(getStatePath(env)), false);

    assert.equal(press(model, ESC), "cancel");
    assert.equal(fs.existsSync(getStatePath(env)), false);

    // same with q and Ctrl-C, on an existing state file
    setMode("claude", { env });
    const before = fs.readFileSync(getStatePath(env), "utf8");
    const m2 = createTuiModel(loadState({ env }), { cwd: dir, env });
    assert.equal(press(m2, " ", RIGHT, RIGHT, ESC, "q"), "cancel");
    const m3 = createTuiModel(loadState({ env }), { cwd: dir, env });
    assert.equal(press(m3, " ", "\x03"), "cancel");
    assert.equal(fs.readFileSync(getStatePath(env), "utf8"), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TUI saves the whole draft in one commit, only with the touched fields", () => {
  const { dir, env } = makeEnv();
  try {
    const model = createTuiModel(loadState({ env }), { cwd: dir, env });
    // check Codex, open its params, cycle model (auto -> gpt-6.3-astra), go to Fast, toggle, back, save
    assert.equal(press(model, " ", RIGHT, RIGHT, DOWN, DOWN, " ", ESC, ENTER), "save");
    const saved = commitTuiDraft(model, { env });
    assert.equal(saved.mode, "codex");
    assert.equal(saved.codex.model, "gpt-6.3-astra");
    assert.equal(saved.codex.effort, "xhigh");
    assert.equal(saved.codex.fast, true);
    assert.deepEqual(saved.claude, { model: "auto", effort: "high", fast: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-router ui --session writes only that conversation, as a partial override", () => {
  const { dir, env } = makeEnv();
  try {
    setMode("claude", { env });
    const model = createTuiModel(loadState({ env }), { cwd: dir, sessionId: "tui-s", env });
    assert.equal(model.scope, "session");
    // Claude row: open params, go to Fast, toggle, use "✓ 启用 Claude 并保存退出"
    assert.equal(press(model, DOWN, RIGHT, DOWN, DOWN, " ", DOWN, DOWN, ENTER), "save");
    const saved = commitTuiDraft(model, { env });
    assert.equal(saved.mode, "claude");
    // mode unchanged and scope unchanged → no mode pinned on the session
    assert.equal(saved.conversations["tui-s"].mode, null);
    assert.deepEqual(saved.conversations["tui-s"].claude, { fast: true });
    assert.equal(saved.claude.fast, false);
    const eff = resolveEffectiveConfig(saved, { sessionId: "tui-s", cwd: dir });
    assert.equal(eff.claude.fast, true);
    assert.equal(eff.claude.model, "auto");

    // switching the selection pins the mode on the session only
    const m2 = createTuiModel(saved, { cwd: dir, sessionId: "tui-s", env });
    assert.equal(press(m2, " ", ENTER), "save");
    const s2 = commitTuiDraft(m2, { env });
    assert.equal(s2.conversations["tui-s"].mode, "codex+claude");
    assert.equal(s2.mode, "claude");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TUI custom model input accepts a whole pasted id", () => {
  const { dir, env } = makeEnv();
  try {
    const model = createTuiModel(loadState({ env }), { cwd: dir, env });
    press(model, RIGHT, "c");
    assert.ok(model.customInput);
    press(model, "\x1b[200~gpt-7.0-preview-2026\x1b[201~");
    assert.equal(model.customInput.value, "gpt-7.0-preview-2026");
    press(model, "x", "\x7f", ENTER);
    assert.equal(model.customInput, null);
    assert.equal(model.draft.codex.model, "gpt-7.0-preview-2026");
    assert.equal(fs.existsSync(getStatePath(env)), true); // created by loadState above, untouched since
    const before = fs.readFileSync(getStatePath(env), "utf8");
    press(model, ESC);
    assert.equal(press(model, ESC), "cancel");
    assert.equal(fs.readFileSync(getStatePath(env), "utf8"), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TUI p key toggles execute/always policy in draft and saves atomically", () => {
  const { dir, env } = makeEnv();
  try {
    const m1 = createTuiModel(loadState({ env }), { cwd: dir, sessionId: "tui-pol", env });
    assert.equal(m1.policy, "execute");
    press(m1, "p");
    assert.equal(m1.policy, "always");
    // Esc cancels without writing
    assert.equal(press(m1, ESC), "cancel");
    assert.equal(resolveEffectiveConfig(loadState({ env }), { sessionId: "tui-pol", cwd: dir }).policy, "execute");

    // Enter saves policy on the session without altering global policy
    const m2 = createTuiModel(loadState({ env }), { cwd: dir, sessionId: "tui-pol", env });
    assert.equal(press(m2, "p", ENTER), "save");
    const saved = commitTuiDraft(m2, { env });
    assert.equal(saved.policy, "execute");
    assert.equal(saved.conversations["tui-pol"].policy, "always");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
