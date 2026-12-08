---
description: Interactive multi-select picker to configure agent-router (Codex, Claude, Off), tune model/effort/fast and exec/always delegation policy on demand, or run instant direct subcommands.
argument-hint: "[off|codex|claude|codex+claude|policy <exec|always>|inherit|status|reset|set <codex|claude> ...] [--exec|--always] [--global]"
---

Follow the `[agent-router ...]` context injected by the `UserPromptSubmit` hook:

- Bare `/route` (or `/route pick`): follow `[agent-router picker]` with `AskUserQuestion` (Call 1: 2 cards — multi-select targets + non-redundant apply/scope choice; Call 2 only if user chose to tune params/policy, showing policy + cards only for checked targets), then run ONE `agent-router` command via Bash and reply with one concise status line.
- Direct `/route <args>`: the hook has already executed the command and provided the receipt — relay that single line to the user without calling any tools.
- Never read files, run `ls`, or invent a placeholder session id.
