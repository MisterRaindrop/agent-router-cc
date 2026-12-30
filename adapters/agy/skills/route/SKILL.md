---
name: route
description: Interactive multi-select picker to enable/disable agent-router targets (Codex, Claude, Off), optionally tune model/effort/fast and exec/always delegation policy only for checked targets, and switch session or global scope.
---

# `/route` — agent-router

- Bare `/agent-router:route` (or `/agent-router:route pick`): the `PreInvocation` hook injects a `[agent-router picker]` system message containing the real conversation id, current effective settings (including `exec` vs `always` policy), and catalog models. Follow it strictly:
  - **Call 1 (`ask_question`, 2 cards)**:
    - Q1 (`is_multi_select: true`): `Codex (<current>)`, `Claude (<current>)`, `Off (关闭路由)` (never add a hardcoded `Codex + Claude` combo option).
    - Q2 `生效方式` (`is_multi_select: false`) offers `(Recommended) 直接用当前参数（仅当前会话）`, `调整模型 / 思考深度 / Fast / 触发策略`, and `直接用当前参数（设为全局默认）`. Add `恢复跟随全局 (inherit)` only when the hook offers it.
  - **Skip Call 2** if Q2 selects `inherit` (takes precedence over Q1) or either direct choice. Direct choices change only the mode at the chosen scope. If Off is checked or no target is checked, also skip Call 2. Only `直接用当前参数（设为全局默认）` turns routing off globally. Choosing to tune with Off turns it off for this session.
  - **Call 2** runs only for `调整模型 / 思考深度 / Fast / 触发策略` with a non-off mode. In one `ask_question` call, show `触发策略` first, then Model / Effort / Fast for each checked target, then `生效范围` (`is_multi_select: false`) last.
    - `(Recommended) 仅当前会话` uses `--session` with only the policy or fields that changed from the current effective settings.
    - `设为全局默认` uses `--global` with the confirmed policy (`--exec` or `--always`) and all three settings for each checked target, including unchanged values. Pass `auto` literally.
  - Run exactly one `run_command` (`BypassSandbox: true`) using the injected command and real session ID. Keep the `AGENT_ROUTER_SESSION_ID` prefix on every global command. Reply in one line.
  - Never read files, run `ls`, or run `--help`. Never invent a placeholder session id.
- Direct commands with args (`/agent-router:route codex`, `codex --always`, `policy exec|always`, `off`, `status`, `inherit`, `set ...`, `reset`): handled directly in the `PreInvocation` hook with zero model calls.
