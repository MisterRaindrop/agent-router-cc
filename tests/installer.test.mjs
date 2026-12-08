import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installTarget, uninstallTarget } from "../src/installer.mjs";

function makeSandboxHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-install-"));
  const homeDir = path.join(root, "home");
  const routerHome = path.join(root, "router");
  fs.mkdirSync(homeDir, { recursive: true });
  const env = { ...process.env, HOME: homeDir, AGENT_ROUTER_HOME: routerHome };
  return { root, homeDir, routerHome, env };
}

test("install all preserves existing configs, wraps existing statusLine, and uninstall restores cleanly", () => {
  const { root, homeDir, env } = makeSandboxHome();
  try {
    // Seed existing AGY settings with unrelated fields + custom statusLine
    const agySettingsPath = path.join(homeDir, ".gemini", "antigravity-cli", "settings.json");
    fs.mkdirSync(path.dirname(agySettingsPath), { recursive: true });
    fs.writeFileSync(
      agySettingsPath,
      JSON.stringify({
        theme: "dark",
        statusLine: { type: "command", command: "echo my-agy-bar", enabled: true },
      })
    );

    // Seed existing Claude settings with unrelated hook + custom statusLine
    const claudeSettingsPath = path.join(homeDir, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(claudeSettingsPath), { recursive: true });
    fs.writeFileSync(
      claudeSettingsPath,
      JSON.stringify({
        model: "opus",
        statusLine: { type: "command", command: "echo my-cc-bar" },
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo keep-me" }] }],
        },
      })
    );

    // Seed existing Codex hooks
    const codexHooksPath = path.join(homeDir, ".codex", "hooks.json");
    fs.mkdirSync(path.dirname(codexHooksPath), { recursive: true });
    fs.writeFileSync(
      codexHooksPath,
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "echo keep-codex" }] }],
        },
      })
    );

    const installed = installTarget("all", { homeDir, env });
    assert.equal(installed.length, 3);
    assert.equal(installed[0].wrappedOriginalStatusLine, true);
    assert.equal(installed[1].wrappedOriginalStatusLine, true);

    // Verify AGY
    const agyAfter = JSON.parse(fs.readFileSync(agySettingsPath, "utf8"));
    assert.equal(agyAfter.theme, "dark");
    assert.match(agyAfter.statusLine.command, /statusline-agy\.sh$/);
    assert.equal(agyAfter.statusLine.stack_with_default, true);
    assert.equal(
      fs.existsSync(path.join(homeDir, ".gemini", "config", "plugins", "agent-router", "hooks.json")),
      true
    );

    // Verify Claude
    const claudeAfter = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
    assert.equal(claudeAfter.model, "opus");
    assert.match(claudeAfter.statusLine.command, /statusline-claude\.sh$/);
    assert.equal(claudeAfter.hooks.UserPromptSubmit.length, 2);

    // Verify Codex
    const codexAfter = JSON.parse(fs.readFileSync(codexHooksPath, "utf8"));
    assert.equal(codexAfter.hooks.SessionStart.length, 2);
    assert.equal(codexAfter.hooks.UserPromptSubmit.length, 1);

    // Re-running install must be idempotent (no duplicate hooks)
    installTarget("all", { homeDir, env });
    assert.equal(
      JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8")).hooks.UserPromptSubmit.length,
      2
    );
    assert.equal(
      JSON.parse(fs.readFileSync(codexHooksPath, "utf8")).hooks.SessionStart.length,
      2
    );

    // Uninstall restores everything losslessly
    uninstallTarget("all", { homeDir, env });

    const agyRestored = JSON.parse(fs.readFileSync(agySettingsPath, "utf8"));
    assert.deepEqual(agyRestored, {
      theme: "dark",
      statusLine: { type: "command", command: "echo my-agy-bar", enabled: true },
    });
    assert.equal(fs.existsSync(path.join(homeDir, ".gemini", "config", "plugins", "agent-router")), false);

    const claudeRestored = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
    assert.deepEqual(claudeRestored, {
      model: "opus",
      statusLine: { type: "command", command: "echo my-cc-bar" },
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo keep-me" }] }],
      },
    });

    const codexRestored = JSON.parse(fs.readFileSync(codexHooksPath, "utf8"));
    assert.deepEqual(codexRestored, {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "echo keep-codex" }] }],
      },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("installed statusLine wrappers lay out the HUD and replay stdin for both commands", async (t) => {
  const { root, homeDir, env } = makeSandboxHome();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  env.PATH = [root, env.PATH].filter(Boolean).join(path.delimiter);
  env.ORIGINAL_STDIN = path.join(root, "original-stdin.json");
  env.ROUTER_STDIN = path.join(root, "router-stdin.json");
  delete env.COLUMNS;

  fs.writeFileSync(
    path.join(root, "agent-router"),
    '#!/bin/sh\ncat > "$ROUTER_STDIN"\nprintf "%s" "$ROUTER_STATUS"\n',
    { mode: 0o755 }
  );

  const input = Buffer.from('{\n  "session_id": "session-123",\n  "cwd": "/project"\n}\n\n');
  const router =
    "\x1b[1m\x1b[35m⚡ Router:\x1b[0m \x1b[36mCodex (gpt-6.2-sol·xhigh)\x1b[0m" +
    " + \x1b[33mClaude (opus-5-5·high)\x1b[0m";
  const short = "\x1b[32mHUD\x1b[0m";
  const atLimit = "x".repeat(26);
  const contextUsage = "Context/Usage ".padEnd(75, "x");
  const wide = "状态".repeat(7);
  const cases = [
    {
      name: "short colored HUD stays inline with a trailing newline",
      original: short + "\n",
      expected: short + " │ " + router,
    },
    { name: "90 visible columns fit", original: atLimit, expected: atLimit + " │ " + router },
    { name: "91 visible columns stack", original: atLimit + "x", expected: atLimit + "x\n" + router },
    {
      name: "multiline HUD stacks even when both lines are short",
      original: "HUD\nUsage\n",
      expected: "HUD\nUsage\n" + router,
    },
    {
      name: "Context/Usage line keeps the full router status on a third line",
      original: `HUD\n${contextUsage}\n`,
      expected: `HUD\n${contextUsage}\n${router}`,
    },
    {
      name: "an empty last HUD line is preserved",
      original: "HUD\n\n",
      expected: "HUD\n\n" + router,
    },
    { name: "wide characters occupy two columns", original: wide, expected: wide + "\n" + router },
    { name: "a narrower terminal lowers the limit", original: short, columns: "66", expected: short + "\n" + router },
    { name: "empty HUD output shows only the router", original: "", expected: router },
    { name: "empty router output shows only the HUD", original: short, routerStatus: "", expected: short },
  ];

  for (const [host, relativeSettingsPath] of [
    ["agy", ".gemini/antigravity-cli/settings.json"],
    ["claude", ".claude/settings.json"],
  ]) {
    const settingsPath = path.join(homeDir, relativeSettingsPath);
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({
      statusLine: {
        type: "command",
        command: 'cat > "$ORIGINAL_STDIN" && printf "%s" "$ORIGINAL_STATUS"',
      },
    }));
    installTarget(host, { homeDir, env });
    const { statusLine } = JSON.parse(fs.readFileSync(settingsPath, "utf8"));

    for (const { name, original, columns, routerStatus = router + "\n", expected } of cases) {
      await t.test(`${host}: ${name}`, () => {
        const output = execFileSync(statusLine.command, [], {
          env: { ...env, COLUMNS: columns, ORIGINAL_STATUS: original, ROUTER_STATUS: routerStatus },
          input,
          encoding: "utf8",
          timeout: 5000,
        });
        assert.equal(output, expected + "\n");
        assert.deepEqual(fs.readFileSync(env.ORIGINAL_STDIN), input);
        assert.deepEqual(fs.readFileSync(env.ROUTER_STDIN), input);
      });
    }
  }
});
