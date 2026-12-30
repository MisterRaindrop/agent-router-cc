import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getStatePath, loadState, setMode, setProviderConfig } from "../src/state.mjs";
import { handleAgyHook, handleClaudeHook, handleCodexHook, runHook } from "../src/hook.mjs";

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-hook-"));
  const env = { ...process.env, HOME: dir, AGENT_ROUTER_HOME: dir, AGENT_ROUTER_NO_AUTO_UPDATE: "1" };
  delete env.AGENT_ROUTER_DEPTH;
  delete env.CODEX_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  // Seed deterministic upstream caches inside the sandbox home so hook tests
  // assert live auto→flagship resolution identically on every machine/CI.
  fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".codex", "models_cache.json"),
    JSON.stringify({
      fetched_at: "2026-12-30T06:00:00Z",
      models: [
        {
          slug: "gpt-6.3-astra",
          visibility: "list",
          priority: 1,
          supported_reasoning_levels: [
            { effort: "low" },
            { effort: "medium" },
            { effort: "high" },
            { effort: "xhigh" },
            { effort: "max" },
            { effort: "ultra" },
            { effort: "persistent" },
          ],
        },
        {
          slug: "gpt-6.2-astra",
          visibility: "list",
          priority: 2,
          supported_reasoning_levels: [{ effort: "high" }, { effort: "xhigh" }],
        },
      ],
    })
  );
  const claudeCatalogDir = path.join(dir, ".claude", "cache", "model-catalog");
  fs.mkdirSync(claudeCatalogDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeCatalogDir, "test-cc.json"),
    JSON.stringify({
      version: 2,
      fetchedAt: 1798592429397,
      catalog: {
        surface: "cc",
        config: {
          id: "cc",
          models: [
            {
              id: "claude-opus-5-6",
              section: "main",
              runtime: { effort_levels: ["low", "medium", "high", "xhigh", "max"] },
            },
            {
              id: "claude-fable-5-2",
              section: "main",
              runtime: { effort_levels: ["low", "medium", "high", "xhigh", "max"] },
            },
          ],
        },
      },
    })
  );
  return { dir, env };
}

function agyMarkdown(out) {
  return out.injectSteps[0].errorMessage.userMessage;
}

test("AGY /agent-router:route <mode> switches the current session with zero model calls", () => {
  const { dir, env } = makeEnv();
  try {
    const out = handleAgyHook(
      {
        conversationId: "conv-1",
        lastUserInput: "/agent-router:route codex",
        cwd: dir,
        invocationNum: 1,
        initialNumSteps: 1,
      },
      { env }
    );
    assert.equal(out.terminationBehavior, "terminate");
    assert.equal(out.injectSteps.length, 1);
    assert.match(agyMarkdown(out), /当前会话/);
    assert.match(agyMarkdown(out), /Codex/);

    // Global remains off, while conv-1 is codex!
    const st = loadState({ env });
    assert.equal(st.mode, "off");
    assert.equal(st.conversations["conv-1"].mode, "codex");

    // Another conversation is NOT affected by conv-1
    const otherRes = handleAgyHook(
      { conversationId: "conv-other", lastUserInput: "hello", cwd: dir, invocationNum: 1 },
      { env }
    );
    assert.deepEqual(otherRes, {});

    // conv-1 gets routed with --session conv-1
    const routedConv1 = handleAgyHook(
      { conversationId: "conv-1", lastUserInput: "implement parser", cwd: dir, invocationNum: 1 },
      { env }
    );
    assert.match(routedConv1.injectSteps[0].systemMessage.systemMessage, /--session conv-1/);

    // Explicit --global updates global default, and the receipt says conv-1 still overrides it
    const globalOut = handleAgyHook(
      {
        conversationId: "conv-1",
        lastUserInput: "/agent-router:route claude --global",
        cwd: dir,
        invocationNum: 1,
      },
      { env }
    );
    assert.equal(loadState({ env }).mode, "claude");
    const receipt = agyMarkdown(globalOut);
    assert.match(receipt, /✓ 全局默认 → Claude/);
    assert.match(receipt, /当前会话仍覆盖为 Codex/);
    assert.match(receipt, /\/agent-router:route inherit/);

    // inherit drops the override: conv-1 now follows global (claude)
    const inheritOut = handleAgyHook(
      { conversationId: "conv-1", lastUserInput: "/agent-router:route inherit", cwd: dir, invocationNum: 1 },
      { env }
    );
    assert.match(agyMarkdown(inheritOut), /已取消覆盖，恢复跟随全局默认 → Claude/);
    const after = loadState({ env });
    assert.equal(after.conversations["conv-1"]?.mode ?? null, null);

    // A second --global write now has nothing to report about the session
    const globalAgain = handleAgyHook(
      { conversationId: "conv-1", lastUserInput: "/agent-router:route codex --global", cwd: dir, invocationNum: 1 },
      { env }
    );
    assert.doesNotMatch(agyMarkdown(globalAgain), /仍覆盖/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AGY bare /agent-router:route opens Option 2 interactive picker directly from live state", () => {
  const { dir, env } = makeEnv();
  try {
    setMode("codex", { env });
    setProviderConfig("codex", { fast: true }, { env });
    const out = handleAgyHook(
      { conversationId: "conv-wiz", lastUserInput: "/agent-router:route", cwd: dir, invocationNum: 1 },
      { env }
    );
    assert.equal(out.terminationBehavior, undefined);
    const msg = out.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /第 1 次 ask_question 只放 2 张卡/);
    assert.match(msg, /Q1「启用哪些目标端？」\(is_multi_select: true\)/);
    assert.match(msg, /Codex \(auto→gpt-6\.3-astra · xhigh · fast\)/);
    const q2 = msg.split("\n").find((line) => line.includes("Q2「生效方式」"));
    assert.match(q2, /is_multi_select: false/);
    assert.deepEqual([...q2.matchAll(/`([^`]+)`/g)].map((match) => match[1]), [
      "(Recommended) 直接用当前参数（仅当前会话）",
      "调整模型 / 思考深度 / Fast / 触发策略",
      "直接用当前参数（设为全局默认）",
    ]);
    assert.doesNotMatch(msg, /（（/);
    assert.match(msg, /（run_command，BypassSandbox: true）/);
    assert.doesNotMatch(msg, /Codex \+ Claude/);
    assert.doesNotMatch(msg, /<id>|<conversationId>/);

    const [questions, apply] = msg.split("第 2 次作答后");
    assert.match(questions, /mode 为 off.*直接用当前参数（设为全局默认）.*AGENT_ROUTER_SESSION_ID=conv-wiz agent-router use off --global.*否则.*agent-router use off --session conv-wiz/);
    assert.match(questions, /直接用当前参数（仅当前会话）.*agent-router use <mode> --session conv-wiz/);
    assert.match(questions, /直接用当前参数（设为全局默认）.*AGENT_ROUTER_SESSION_ID=conv-wiz agent-router use <mode> --global/);
    assert.match(questions, /仅当.*调整模型 \/ 思考深度 \/ Fast \/ 触发策略.*mode ≠ off.*再调用 1 次 ask_question/);

    const groups = questions.split("\n").filter((line) => line.startsWith("  * "));
    assert.equal(groups.length, 4);
    assert.match(groups[0], /触发策略.*exec.*always/);
    assert.match(groups[1], /Codex 模型.*Codex 思考深度.*Codex Fast/);
    assert.match(groups[2], /Claude 模型.*Claude 思考深度.*Claude Fast/);
    assert.match(groups[3], /「生效范围」（is_multi_select: false）.*`\(Recommended\) 仅当前会话`、`设为全局默认`/);

    assert.match(apply, /只运行 1 条命令/);
    assert.match(apply, /「仅当前会话」.*agent-router use <mode> --session conv-wiz.*仅追加.*当前生效值.*未改字段不要传/);
    assert.match(apply, /「设为全局默认」.*AGENT_ROUTER_SESSION_ID=conv-wiz agent-router use <mode> --global.*--exec.*--always.*已勾选.*完整参数/);
    for (const target of ["codex", "claude"]) {
      for (const field of ["model", "effort", "fast"]) {
        assert.ok(apply.includes(`--${target}-${field}`));
      }
    }
    assert.match(apply, /选 auto 时传 `auto`/);

    // Second invocation of the same turn does nothing
    const again = handleAgyHook(
      { conversationId: "conv-wiz", lastUserInput: "/agent-router:route", cwd: dir, invocationNum: 2 },
      { env }
    );
    assert.deepEqual(again, {});

    // /agent-router:route status still runs with zero model calls
    const statusOut = handleAgyHook(
      { conversationId: "conv-wiz", lastUserInput: "/agent-router:route status", cwd: dir, invocationNum: 1 },
      { env }
    );
    assert.equal(statusOut.terminationBehavior, "terminate");
    assert.match(agyMarkdown(statusOut), /Codex/);

    // Without a conversation id, bare /route refuses instead of printing a placeholder
    const noId = handleAgyHook({ lastUserInput: "/agent-router:route", cwd: dir }, { env });
    assert.equal(noId.terminationBehavior, "terminate");
    assert.match(agyMarkdown(noId), /无法获取当前会话 ID/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AGY /agent-router:route pick alias opens the same Option 2 picker", () => {
  const { dir, env } = makeEnv();
  try {
    const out = handleAgyHook(
      { conversationId: "conv-pick", lastUserInput: "/agent-router:route pick", cwd: dir, invocationNum: 1 },
      { env }
    );
    assert.equal(out.terminationBehavior, undefined);
    const msg = out.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /Q1「启用哪些目标端？」\(is_multi_select: true\)/);
    assert.match(msg, /--session conv-pick/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AGY session-scoped command without a conversation id errors and writes nothing", () => {
  const { dir, env } = makeEnv();
  try {
    loadState({ env });
    const before = fs.readFileSync(getStatePath(env), "utf8");
    const out = handleAgyHook({ lastUserInput: "/agent-router:route codex", cwd: dir }, { env });
    assert.equal(out.terminationBehavior, "terminate");
    assert.match(agyMarkdown(out), /⚠ 无法获取当前会话 ID，未做任何修改/);
    assert.match(agyMarkdown(out), /--global/);
    assert.equal(fs.readFileSync(getStatePath(env), "utf8"), before);

    const typo = handleAgyHook(
      { conversationId: "c1", lastUserInput: "/agent-router:route codex --sesion c2", cwd: dir },
      { env }
    );
    assert.match(agyMarkdown(typo), /⚠ Unknown option "--sesion"/);
    assert.equal(fs.readFileSync(getStatePath(env), "utf8"), before);

    // first param valid, second invalid → nothing written at all
    const half = handleAgyHook(
      {
        conversationId: "c1",
        lastUserInput: "/agent-router:route codex --model gpt-new --effort bogus",
        cwd: dir,
        invocationNum: 1,
      },
      { env }
    );
    assert.match(agyMarkdown(half), /⚠ Invalid effort/);
    assert.equal(fs.readFileSync(getStatePath(env), "utf8"), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AGY de-duplicates hosts that number invocations from 0", () => {
  const { dir, env } = makeEnv();
  try {
    const first = handleAgyHook(
      { conversationId: "c0", lastUserInput: "/agent-router:route codex", cwd: dir, invocationNum: 0 },
      { env }
    );
    assert.equal(first.terminationBehavior, "terminate");
    // Same turn, second call (numbered 1 on a 0-based host): must not fire again
    const second = handleAgyHook(
      { conversationId: "c0", lastUserInput: "/agent-router:route codex", cwd: dir, invocationNum: 1 },
      { env }
    );
    assert.deepEqual(second, {});

    setMode("claude", { env });
    const routed0 = handleAgyHook(
      { conversationId: "c0b", lastUserInput: "do it", cwd: dir, invocationNum: 0 },
      { env }
    );
    assert.equal(routed0.injectSteps.length, 1);
    const routed1 = handleAgyHook(
      { conversationId: "c0b", lastUserInput: "do it", cwd: dir, invocationNum: 1 },
      { env }
    );
    assert.deepEqual(routed1, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AGY PreInvocation deduplicates multiple invocations in the same turn even when initialNumSteps grows", () => {
  const { dir, env } = makeEnv();
  try {
    setMode("codex", { env });
    const first = handleAgyHook(
      {
        conversationId: "conv-dup",
        lastUserInput: "build feature X",
        cwd: dir,
        invocationNum: 1,
        initialNumSteps: 4,
      },
      { env }
    );
    assert.equal(first.injectSteps.length, 1);
    assert.match(first.injectSteps[0].systemMessage.systemMessage, /agent-router run codex/);

    const secondSameTurn = handleAgyHook(
      {
        conversationId: "conv-dup",
        lastUserInput: "build feature X",
        cwd: dir,
        invocationNum: 2,
        initialNumSteps: 7,
      },
      { env }
    );
    assert.deepEqual(secondSameTurn, {});

    const nextTurnSameText = handleAgyHook(
      {
        conversationId: "conv-dup",
        lastUserInput: "build feature X",
        cwd: dir,
        invocationNum: 1,
        initialNumSteps: 9,
      },
      { env }
    );
    assert.equal(nextTurnSameText.injectSteps.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude UserPromptSubmit injects for codex mode and skips self/nested", () => {
  const { dir, env } = makeEnv();
  try {
    setMode("codex", { env });
    const injected = handleClaudeHook({ prompt: "write tests", cwd: dir }, { env });
    assert.match(injected, /agent-router run codex/);

    const nested = handleClaudeHook(
      { prompt: "write tests", cwd: dir },
      { env: { ...env, AGENT_ROUTER_DEPTH: "1" } }
    );
    assert.equal(nested, "");

    setMode("claude", { env });
    const selfSkipped = handleClaudeHook({ prompt: "write tests", cwd: dir }, { env });
    assert.equal(selfSkipped, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex SessionStart and UserPromptSubmit adhere to protocol", () => {
  const { dir, env } = makeEnv();
  try {
    setMode("claude", { env });
    const sessionBanner = handleCodexHook(
      { hook_event_name: "SessionStart", cwd: dir },
      { env, updateTitle: false }
    );
    assert.match(sessionBanner, /⚡ Router: Claude · auto→opus-5-6 · high/);

    const routed = runHook(
      "codex",
      JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "audit code", cwd: dir }),
      { env, updateTitle: false }
    );
    assert.match(routed, /agent-router run claude/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude hook injects the real session_id for /route and executes direct commands itself", () => {
  const { dir, env } = makeEnv();
  try {
    const picker = handleClaudeHook({ prompt: "/route", session_id: "cl-1", cwd: dir }, { env });
    assert.notEqual(picker, "");
    assert.match(picker, /第 1 次 AskUserQuestion 只放 2 张卡/);
    assert.match(picker, /multiSelect: true/);
    assert.match(picker, /「生效范围」（multiSelect: false）.*\(Recommended\) 仅当前会话.*设为全局默认/);
    assert.match(picker, /（用 Bash 工具）/);
    assert.doesNotMatch(picker, /（（|Q2「生效方式」.*inherit/);
    assert.match(picker, /--session cl-1/);
    assert.match(picker, /gpt-6\.3-astra/);
    assert.match(picker, /gpt-6\.2-astra/);

    const pickAlias = handleClaudeHook({ prompt: "/agent-router:route pick", session_id: "cl-1", cwd: dir }, { env });
    assert.match(pickAlias, /第 1 次 AskUserQuestion 只放 2 张卡/);
    assert.match(pickAlias, /--session cl-1/);

    const direct = handleClaudeHook({ prompt: "/agent-router:route codex", session_id: "cl-1", cwd: dir }, { env });
    assert.match(direct, /已由 Hook 直接执行完毕/);
    assert.match(direct, /不要再调用任何工具/);
    assert.match(direct, /✓ 当前会话 `cl-1` → \*\*Codex\*\*/);
    const st = loadState({ env });
    assert.equal(st.conversations["cl-1"].mode, "codex");
    assert.equal(st.mode, "off");

    const setFast = handleClaudeHook(
      { prompt: "/route set codex --fast on", session_id: "cl-1", cwd: dir },
      { env }
    );
    assert.match(setFast, /Codex 参数 → `auto→gpt-6\.3-astra · xhigh · fast`/);
    assert.deepEqual(loadState({ env }).conversations["cl-1"].codex, { fast: true });

    const withOverride = handleClaudeHook({ prompt: "/route", session_id: "cl-1", cwd: dir }, { env });
    assert.match(withOverride, /Q2「生效方式」.*直接用当前参数（设为全局默认）.*恢复跟随全局 \(inherit\)/);
    assert.match(withOverride, /恢复跟随全局.*agent-router inherit --session cl-1/);
    assert.match(withOverride, /Codex Fast（当前 on/);
    assert.match(withOverride, /「设为全局默认」.*AGENT_ROUTER_SESSION_ID=cl-1 agent-router use <mode> --global.*即使.*相同也要传/);

    const off = handleClaudeHook({ prompt: "/route off", session_id: "cl-1", cwd: dir }, { env });
    assert.match(off, /\*\*OFF\*\*/);

    const inherit = handleClaudeHook({ prompt: "/route inherit", session_id: "cl-1", cwd: dir }, { env });
    assert.match(inherit, /恢复跟随全局默认/);
    assert.equal(loadState({ env }).conversations["cl-1"]?.mode ?? null, null);

    const noSession = handleClaudeHook({ prompt: "/route codex", cwd: dir }, { env });
    assert.match(noSession, /⚠ 无法获取当前会话 ID/);
    assert.equal(loadState({ env }).mode, "off");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
