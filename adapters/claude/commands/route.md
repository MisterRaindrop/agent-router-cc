---
description: Interactive multi-select picker to configure agent-router (Codex, Claude, Off), tune model/effort/fast and exec/always delegation policy on demand, or run instant direct subcommands.
argument-hint: "[off|codex|claude|codex+claude|policy <exec|always>|inherit|status|reset|set <codex|claude> ...] [--exec|--always] [--global]"
---

Follow the `[agent-router ...]` context injected by the `UserPromptSubmit` hook:

- For bare `/route` or `/route pick`, follow `[agent-router picker]` with `AskUserQuestion`.
  - **Call 1** has two cards. Q1 selects targets (`multiSelect: true`). Q2 `生效方式` (`multiSelect: false`) offers `(Recommended) 直接用当前参数（仅当前会话）`, `调整模型 / 思考深度 / Fast / 触发策略`, and `直接用当前参数（设为全局默认）`. Add `恢复跟随全局 (inherit)` only when the hook offers it.
  - **Skip Call 2** if Q2 selects `inherit` (takes precedence over Q1) or either direct choice. Direct choices change only the mode at the chosen scope. If Off is checked or no target is checked, also skip Call 2. Only `直接用当前参数（设为全局默认）` turns routing off globally. Choosing to tune with Off turns it off for this session.
  - **Call 2** runs only for `调整模型 / 思考深度 / Fast / 触发策略` with a non-off mode. In one `AskUserQuestion` call, show `触发策略` first, then Model / Effort / Fast for each checked target, then `生效范围` (`multiSelect: false`) last.
    - `(Recommended) 仅当前会话` uses `--session` with only the policy or fields that changed from the current effective settings.
    - `设为全局默认` uses `--global` with the confirmed policy (`--exec` or `--always`) and all three settings for each checked target, including unchanged values. Pass `auto` literally.
  - Run exactly one `agent-router` command via Bash using the injected session ID. Keep the `AGENT_ROUTER_SESSION_ID` prefix on every global command. Reply in one line.
- Direct `/route <args>`: the hook has already executed the command and provided the receipt — relay that single line to the user without calling any tools.
- Never read files, run `ls`, or invent a placeholder session id.
