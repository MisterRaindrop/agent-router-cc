import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultState } from "../src/state.mjs";
import { evaluateRoute, parseRouteCommand } from "../src/router.mjs";
import { formatStatusLine } from "../src/statusline.mjs";

// Run as a top-level host even when npm test runs inside a delegated agent.
// The nested routing test supplies its own depth explicitly.
delete process.env.AGENT_ROUTER_DEPTH;

const MOCK_CATALOG = {
  codex: {
    source: "codex-cache",
    defaultModel: "gpt-6.3-astra",
    models: ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"],
    effortsByModel: {
      "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
    },
    allEfforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  },
  claude: {
    source: "claude-cache",
    defaultModel: "claude-opus-5-6",
    models: ["claude-opus-5-6", "claude-fable-5-2", "claude-sonnet-5-6"],
    effortsByModel: {
      "claude-opus-5-6": ["low", "medium", "high", "xhigh", "max"],
    },
    allEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
};

test("mode=off passes through without injection", () => {
  const state = createDefaultState(undefined, { catalog: MOCK_CATALOG });
  const res = evaluateRoute({ state, host: "agy", prompt: "fix tests", catalog: MOCK_CATALOG });
  assert.equal(res.action, "pass");
  assert.equal(res.reason, "mode_off");
  assert.equal(res.message, null);
});

test("single target generates concise one-liner and prevents self-loop", () => {
  const state = createDefaultState(undefined, { catalog: MOCK_CATALOG });
  state.mode = "codex";

  const onAgy = evaluateRoute({ state, host: "agy", prompt: "refactor auth", catalog: MOCK_CATALOG });
  assert.equal(onAgy.action, "inject");
  assert.match(onAgy.message, /agent-router run codex/);
  assert.match(onAgy.message, /model=auto\(gpt-6\.3-astra\), effort=xhigh, fast=off/);

  const onCodex = evaluateRoute({ state, host: "codex", prompt: "refactor auth", catalog: MOCK_CATALOG });
  assert.equal(onCodex.action, "pass");
  assert.equal(onCodex.reason, "self_host");

  state.mode = "claude";
  const onClaude = evaluateRoute({ state, host: "claude", prompt: "review diff", catalog: MOCK_CATALOG });
  assert.equal(onClaude.action, "pass");
  assert.equal(onClaude.reason, "self_host");

  const claudeFromAgy = evaluateRoute({ state, host: "agy", prompt: "review diff", catalog: MOCK_CATALOG });
  assert.equal(claudeFromAgy.action, "inject");
  assert.match(claudeFromAgy.message, /agent-router run claude/);
  assert.match(claudeFromAgy.message, /model=auto\(claude-opus-5-6\), effort=high, fast=off/);
});

test("dual mode adapts delegation per host to avoid nesting self", () => {
  const state = createDefaultState();
  state.mode = "codex+claude";

  const onAgy = evaluateRoute({ state, host: "agy", prompt: "ship feature" });
  assert.equal(onAgy.action, "inject");
  assert.match(onAgy.message, /agent-router run codex/);
  assert.match(onAgy.message, /agent-router run claude/);

  const onCodex = evaluateRoute({ state, host: "codex", prompt: "ship feature" });
  assert.equal(onCodex.action, "inject");
  assert.doesNotMatch(onCodex.message, /agent-router run codex/);
  assert.match(onCodex.message, /agent-router run claude/);

  const onClaude = evaluateRoute({ state, host: "claude", prompt: "ship feature" });
  assert.equal(onClaude.action, "inject");
  assert.match(onClaude.message, /agent-router run codex/);
  assert.doesNotMatch(onClaude.message, /agent-router run claude/);
});

test("guardrails: AGENT_ROUTER_DEPTH, @local / !local escape, and /route control", () => {
  const state = createDefaultState();
  state.mode = "codex";

  const nested = evaluateRoute({
    state,
    host: "agy",
    prompt: "hello",
    env: { AGENT_ROUTER_DEPTH: "1" },
  });
  assert.equal(nested.action, "pass");
  assert.equal(nested.reason, "nested_depth");

  const atLocal = evaluateRoute({ state, host: "agy", prompt: "@local explain this" });
  assert.equal(atLocal.action, "pass");
  assert.equal(atLocal.reason, "local_escape");

  const bangLocal = evaluateRoute({ state, host: "agy", prompt: "!local explain this" });
  assert.equal(bangLocal.action, "pass");
  assert.equal(bangLocal.reason, "local_escape");

  const routeCmd = evaluateRoute({ state, host: "agy", prompt: "/route off" });
  assert.equal(routeCmd.action, "control");
  assert.equal(routeCmd.reason, "route_command");
});

test("parseRouteCommand parses modes, set flags, policy, reset, status, pick, and inherit", () => {
  assert.deepEqual(parseRouteCommand("/route off"), {
    kind: "use",
    mode: "off",
    policy: undefined,
    codex: {},
    claude: {},
    scope: null,
    sessionId: null,
  });

  assert.deepEqual(
    parseRouteCommand("/route set codex --model gpt-6.2-astra --effort high --fast on"),
    {
      kind: "set",
      target: "codex",
      patch: { model: "gpt-6.2-astra", effort: "high", fast: true },
      policy: undefined,
      scope: null,
      sessionId: null,
    }
  );

  assert.deepEqual(parseRouteCommand("/route policy always --global"), {
    kind: "policy",
    policy: "always",
    scope: "global",
    sessionId: null,
  });

  assert.deepEqual(parseRouteCommand("/route policy exec"), {
    kind: "policy",
    policy: "execute",
    scope: null,
    sessionId: null,
  });

  assert.deepEqual(parseRouteCommand("/route reset claude"), {
    kind: "reset",
    target: "claude",
    scope: null,
    sessionId: null,
  });

  assert.deepEqual(parseRouteCommand("/agent-router:route"), { kind: "help" });
  assert.deepEqual(parseRouteCommand("/agent-router:route pick"), { kind: "pick" });
  assert.deepEqual(parseRouteCommand("/agent-router:route inherit"), {
    kind: "inherit",
    scope: null,
    sessionId: null,
  });
  assert.equal(parseRouteCommand("/route use inherit").kind, "inherit");

  assert.deepEqual(parseRouteCommand("/agent-router:route codex --fast on --always --global"), {
    kind: "use",
    mode: "codex",
    policy: "always",
    codex: { fast: true },
    claude: {},
    scope: "global",
    sessionId: null,
  });

  assert.deepEqual(
    parseRouteCommand("/route codex+claude --codex-fast on --claude-effort max"),
    {
      kind: "use",
      mode: "codex+claude",
      policy: undefined,
      codex: { fast: true },
      claude: { effort: "max" },
      scope: null,
      sessionId: null,
    }
  );

  assert.equal(parseRouteCommand("hello"), null);
});

test("parseRouteCommand rejects unknown flags, conflicting scopes, and ambiguous single-target flags", () => {
  const typo = parseRouteCommand("/route codex --sesion abc");
  assert.equal(typo.kind, "error");
  assert.match(typo.message, /Unknown option "--sesion"/);

  const conflict = parseRouteCommand("/route codex --global --workspace");
  assert.equal(conflict.kind, "error");
  assert.match(conflict.message, /冲突/);

  const conflict2 = parseRouteCommand("/route codex --global --session s1");
  assert.equal(conflict2.kind, "error");

  const ambiguous = parseRouteCommand("/route codex+claude --model gpt-6.2-sol");
  assert.equal(ambiguous.kind, "error");
  assert.match(ambiguous.message, /歧义/);

  const badEffort = parseRouteCommand("/route codex --effort bogus", { catalog: MOCK_CATALOG });
  assert.equal(badEffort.kind, "error");
  assert.match(badEffort.message, /Invalid effort/);

  const validMax = parseRouteCommand("/route codex --effort ultra", { catalog: MOCK_CATALOG });
  assert.equal(validMax.kind, "use");
  assert.equal(validMax.codex.effort, "ultra");

  const stray = parseRouteCommand("/route codex claude");
  assert.equal(stray.kind, "error");

  const dup = parseRouteCommand("/route codex --model a --model b");
  assert.equal(dup.kind, "error");

  const setOther = parseRouteCommand("/route set codex --claude-model x");
  assert.equal(setOther.kind, "error");

  const setEmpty = parseRouteCommand("/route set codex");
  assert.equal(setEmpty.kind, "error");

  const missingValue = parseRouteCommand("/route codex --model");
  assert.equal(missingValue.kind, "error");
  assert.match(missingValue.message, /Missing value/);

  const conflictPolicy = parseRouteCommand("/route codex --exec --always");
  assert.equal(conflictPolicy.kind, "error");
  assert.match(conflictPolicy.message, /冲突/);
});

test("default execute policy keeps discussion/planning local, while always and @exec force direct delegation", () => {
  const state = createDefaultState();
  state.mode = "codex";
  assert.equal(state.policy, "execute");

  const execRes = evaluateRoute({ state, host: "agy", prompt: "怎么设计架构更好？" });
  assert.equal(execRes.action, "inject");
  assert.equal(execRes.policy, "execute");
  assert.match(execRes.message, /\[agent-router \| exec\]/);
  assert.match(execRes.message, /讨论、问答、方案设计/);

  const forcedRes = evaluateRoute({ state, host: "agy", prompt: "@exec 重构登录模块" });
  assert.equal(forcedRes.action, "inject");
  assert.match(forcedRes.message, /^\[agent-router\] 本轮任务请直接交给 Codex 执行/);

  state.policy = "always";
  const alwaysRes = evaluateRoute({ state, host: "agy", prompt: "重构登录模块" });
  assert.equal(alwaysRes.policy, "always");
  assert.match(alwaysRes.message, /^\[agent-router\] 本轮任务请直接交给 Codex 执行/);
});

test("delegation one-liner always carries the host session and uses a stdin heredoc", () => {
  const state = createDefaultState();
  state.mode = "codex"; // inherited from global, no session override
  const res = evaluateRoute({ state, host: "agy", prompt: "fix it", sessionId: "conv-x" });
  assert.equal(res.action, "inject");
  assert.equal(res.scope, "global");
  assert.match(res.message, /agent-router run codex --session conv-x - <<'AGENT_ROUTER_EOF'/);
  assert.doesNotMatch(res.message, /"<任务说明>"/);

  const noSession = evaluateRoute({ state, host: "agy", prompt: "fix it" });
  assert.doesNotMatch(noSession.message, /--session/);
});

test("statusLine formats expected single-line text across modes, policies, and hosts", () => {
  const state = createDefaultState(undefined, { catalog: MOCK_CATALOG });
  assert.equal(formatStatusLine(state, { host: "agy", color: false, catalog: MOCK_CATALOG }), "○ Router: OFF");

  state.mode = "codex";
  assert.equal(
    formatStatusLine(state, { host: "agy", color: false, catalog: MOCK_CATALOG }),
    "⚡ Router: Codex · auto→gpt-6.3-astra · xhigh [exec]"
  );
  assert.equal(
    formatStatusLine(state, { host: "codex", color: false, catalog: MOCK_CATALOG }),
    "⚡ Router: Codex (本端) · auto→gpt-6.3-astra · xhigh [exec]"
  );

  state.policy = "always";
  assert.equal(
    formatStatusLine(state, { host: "agy", color: false, catalog: MOCK_CATALOG }),
    "⚡ Router: Codex · auto→gpt-6.3-astra · xhigh [all]"
  );
  state.policy = "execute";

  state.codex.fast = true;
  assert.equal(
    formatStatusLine(state, { host: "agy", color: false, catalog: MOCK_CATALOG }),
    "⚡ Router: Codex · auto→gpt-6.3-astra · xhigh · fast [exec]"
  );

  state.mode = "claude";
  assert.equal(
    formatStatusLine(state, { host: "agy", color: false, catalog: MOCK_CATALOG }),
    "⚡ Router: Claude · auto→opus-5-6 · high [exec]"
  );

  state.mode = "codex+claude";
  assert.equal(
    formatStatusLine(state, { host: "agy", color: false, catalog: MOCK_CATALOG }),
    "⚡ Router: Codex (auto→gpt-6.3-astra·xhigh·fast) + Claude (auto→opus-5-6·high) [exec]"
  );
});
