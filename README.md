# agent-router (v2)

Ultra-thin, zero-dependency multi-client router for **AGY (`agy` CLI)**, **Claude Code (`claude`)**, and **Codex CLI (`codex`)**.

- Shared atomic state (`~/.agent-router/state.json`) with per-session isolation (`session > workspace > global`)
- Always-visible bottom `statusLine` (auto-wraps cleanly around multi-line HUDs like `agy-hud`)
- Default `exec` policy: discussion and planning stay on the host model; concrete code/execution turns delegate to Codex / Claude (switchable to `always` per session or globally)
- Codex delegation runs over `codex app-server --stdio` and auto-accepts `mcpServer/elicitation/request` (built-in Computer Use / `cua_repl`) and tool approvals
- Pure Node.js `>= 20` ESM, zero runtime dependencies

> Legacy v1 code is archived on the `v1-archive` branch and tag.

---

## Default Configuration

| Target | Default Model | Default Effort | Effort Options | Fast |
|---|---|---|---|---|
| **Codex** | `gpt-6.2-sol` | `xhigh` | `low` / `medium` / `high` / `xhigh` | `false` (`serviceTier: "fast"`) |
| **Claude** | `claude-opus-5-5` | `high` | `low` / `medium` / `high` / `max` | `false` (`--settings '{"fastMode":true}'`) |

Default delegation policy: `execute` (`exec`).

---

## Install

```bash
npm link
agent-router install agy     # or: claude | codex | all
```

Restore original host configs losslessly:

```bash
agent-router uninstall all
```

---

## Core Commands

| Command | Description |
|---|---|
| `/agent-router:route` | Interactive multi-select picker in AGY / Claude Code |
| `/agent-router:route <off\|codex\|claude\|codex+claude\|inherit\|status>` | Instant zero-LLM switch in AGY |
| `agent-router` / `agent-router ui [--session <id>]` | Zero-latency terminal TUI picker |
| `agent-router use <mode> [--session <id> \| --global] [--exec \| --always]` | Switch mode / policy |
| `agent-router policy <execute\|always> [--session <id> \| --global]` | Switch delegation policy |
| `agent-router set <codex\|claude> [--model M] [--effort E] [--fast on\|off]` | Update target settings |
| `agent-router run <codex\|claude> "<prompt>" [--session <id>] [--new]` | Run delegated CLI (stdin via `-`) |
| `agent-router reset [codex\|claude\|all] [--session <id>]` | Clear saved delegated threads |

Escape / force prefixes in chat:
- `@local ` / `!local ` — force current turn to stay on host model
- `@exec ` / `!exec ` — force current turn to delegate immediately

---

## Test

```bash
npm test
```
