---
name: agent-router
description: Switch or configure agent-router default routing (off, codex, claude, codex+claude) synced with AGY and Claude Code.
---

# agent-router (Codex CLI)

Use the `agent-router` CLI to inspect or update shared routing state (`~/.agent-router/state.json`):

- `agent-router` / `agent-router ui [--session <id>]` — Open the interactive TUI picker (draft; Enter saves, Esc/q discards)
- `agent-router use <off|codex|claude|codex+claude> [--session <id> | --global | --workspace]` — Switch mode
- `agent-router inherit --session <id>` — Drop a session override and follow the global default again
- `agent-router set <codex|claude> [--model M] [--effort E] [--fast on|off]` — Tune target config
- `agent-router run claude - <<'AGENT_ROUTER_EOF'` … `AGENT_ROUTER_EOF` — Delegate a task to Claude Code (prompt via stdin, no quoting needed)
- `agent-router reset [codex|claude|all] [--session <id>]` — Clear saved delegated threads

Prefix a prompt with `@local ` or `!local ` to bypass routing for a single turn.
