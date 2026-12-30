# agent-router (v2.1)

Ultra-thin, zero-dependency multi-client router for **AGY (`agy` CLI)**, **Claude Code (`claude`)**, and **Codex CLI (`codex`)**.

- Shared atomic state (`~/.agent-router/state.json`) with per-session isolation (`session > workspace > global`)
- **Live upstream model & effort discovery**: defaults to `auto` (tracks Codex & Claude's latest upstream flagship automatically from `~/.codex/models_cache.json`, `codex app-server model/list`, and `~/.claude/cache/model-catalog/*-cc.json`) — no plugin release needed when upstream ships new models or effort tiers
- **Automatic plugin code updates**: throttled background fast-forward updates (clean git checkouts) or global npm upgrades (`agent-router update`), safe by default (never touches dirty trees or diverged branches)
- Always-visible bottom `statusLine` (auto-wraps cleanly around multi-line HUDs like `agy-hud`)
- Default `exec` policy: discussion and planning stay on the host model; concrete code/execution turns delegate to Codex / Claude (switchable to `always` per session or globally)
- Codex delegation runs over `codex app-server --stdio` and auto-accepts `mcpServer/elicitation/request` (built-in Computer Use / `cua_repl`) and tool approvals
- Pure Node.js `>= 20` ESM, zero runtime dependencies

> Legacy v1 code is archived on the `v1-archive` branch and tag.

---

## Default Configuration

| Target | Default Model | Default Effort | Effort Options | Fast |
|---|---|---|---|---|
| **Codex** | `auto` (follows live upstream flagship, e.g. `gpt-6.3-astra`) | `xhigh` | Dynamic per model (`low` … `persistent`) | `false` (`serviceTier: "fast"`) |
| **Claude** | `auto` (follows live upstream flagship, e.g. `claude-opus-5-6`, fallback `opus`) | `high` | Dynamic per model (`low` / `medium` / `high` / `xhigh` / `max`) | `false` (`--settings '{"fastMode":true}'`) |

- Default delegation policy: `execute` (`exec`).
- Plugin auto-update: `enabled: true`, check interval `6h` (disable via `agent-router update --auto off` or `AGENT_ROUTER_NO_AUTO_UPDATE=1`).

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
| `agent-router inherit [--session <id> \| --workspace]` | Drop override, follow global again |
| `agent-router set <codex\|claude> [--model M\|auto] [--effort E] [--fast on\|off]` | Update target settings |
| `agent-router run <codex\|claude> "<prompt>" [--session <id>] [--new]` | Run delegated CLI (stdin via `-`) |
| `agent-router reset [codex\|claude\|all] [--session <id>]` | Clear saved delegated threads |
| `agent-router sync [--no-probe] [--json]` | Refresh upstream Codex & Claude model/effort catalogs |
| `agent-router update [--check] [--auto on\|off] [--interval <hours>]` | Check, apply, or configure plugin code auto-update |

Escape / force prefixes in chat:
- `@local ` / `!local ` — force current turn to stay on host model
- `@exec ` / `!exec ` — force current turn to delegate immediately

---

## Test

```bash
npm test
```
