---
name: route
description: Interactive multi-select picker to enable/disable agent-router targets (Codex, Claude, Off), optionally tune model/effort/fast and exec/always delegation policy only for checked targets, and switch session or global scope.
---

# `/route` — agent-router

- Bare `/agent-router:route` (or `/agent-router:route pick`): the `PreInvocation` hook injects a `[agent-router picker]` system message containing the real conversation id, current effective settings (including `exec` vs `always` policy), and catalog models. Follow it strictly:
  - **Call 1 (`ask_question`, 2 cards)**:
    - Q1 (`is_multi_select: true`): `Codex (<current>)`, `Claude (<current>)`, `Off (关闭路由)` (never add a hardcoded `Codex + Claude` combo option).
    - Q2 (`is_multi_select: false`): `(Recommended) 直接用当前参数（仅当前会话）`, `调整模型 / 思考深度 / Fast / 触发策略（仅当前会话）`, `设为全局默认` (plus `恢复跟随全局 (inherit)` if the injected message includes it).
  - If user picks `Off`, `直接用当前参数`, `设为全局默认`, or `恢复跟随全局`: **skip Call 2**, run ONE `run_command` (`BypassSandbox: true`) as instructed, and reply in 1 line.
  - Only if user picks `调整模型 / 思考深度 / Fast / 触发策略` and `mode !== "off"`: make ONE more `ask_question` call containing the `触发策略` (`exec` / `always`) card plus Model / Effort / Fast cards **only for the target(s) checked in Q1**, then run ONE `run_command` (`BypassSandbox: true`) passing only the changed fields, and reply in 1 line.
  - Never read files, run `ls`, or run `--help`. Never invent a placeholder session id.
- Direct commands with args (`/agent-router:route codex`, `codex --always`, `policy exec|always`, `off`, `status`, `inherit`, `set ...`, `reset`): handled directly in the `PreInvocation` hook with zero model calls.
