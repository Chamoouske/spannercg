# SpannerCG Plugin

**A code graph for your AI agent. This plugin serves a shared graph from Google Cloud Spanner; for local files with no Google Cloud, use the CLI from this fork.**

> **Shared Spanner mode only.** The plugin launches the published upstream package (`npx @google-cloud/spannercg@…`), which has no sqlite backend. For the local, no-Google mode, install the CLI from a clone of this fork instead: see the [README](../README.md#install-the-cli-platform-team-and-other-coding-agents).

This plugin connects your AI coding agent (Antigravity, Claude Code, Codex, or any [Agent Plugins](https://agent-plugins.org)–compatible client) to SpannerCG over MCP. Ask how a feature works, trace call paths across functions and dynamic dispatch, or check blast radius before editing — in one call, for repositories you cloned and repositories you never checked out.

## What's included

- **MCP server (`spannercg`):** launches `@google-cloud/spannercg` (`serve --mcp`) via `npx`, exposing `spannercg_explore` and `spannercg_list_repos`.
- **Skills:**
  - `spannercg` — teaches the agent and subagents when to query the code graph vs. built-in tools.
  - `spannercg-setup` — walks you through one-time setup: local files with no Google Cloud (it points you to the fork's CLI), or a connection to your team's Cloud Spanner instance or a local Spanner Omni container.
- **Rules / context:** lightweight, conditional guidance (`rules/AGENTS.md` for Antigravity, `SPANNERCG.md` for Gemini CLI) that stays quiet in non-onboarded repositories.

## Prerequisites

- **Node.js** `22.16+` (or `24+`).
- **Local files (sqlite):** nothing else. No `gcloud`, no Docker, no credentials. Use the CLI from a clone of this fork, not this plugin (see the note at the top).
- **Shared Spanner mode only:** `gcloud` authenticated with Application Default Credentials (`gcloud auth application-default login`) and `roles/spanner.databaseReader` on your team's Google Cloud Spanner instance.

## Installation

### Antigravity

```bash
agy plugin install https://github.com/cloudspannerecosystem/spannercg/plugin
```

### Claude Code

```bash
claude plugin marketplace add cloudspannerecosystem/spannercg
claude plugin install spannercg@spannercg
```

To avoid first-use approval prompts in Claude Code, allow the plugin's MCP tools (`mcp__plugin_spannercg_spannercg__*`) in your Claude settings.

### Codex

```bash
codex plugin marketplace add cloudspannerecosystem/spannercg
codex plugin add spannercg@spannercg
```

## One-time setup

**Local files, no Google Cloud (default for this fork).** Skip the plugin. Install the CLI from a clone of the fork ([README](../README.md#install-the-cli-platform-team-and-other-coding-agents)), then:

```bash
spannercg setup --backend sqlite   # saves the profile and wires your agents
cd <your-project> && spannercg index
```

**Shared Spanner mode.** After installing the plugin, ask your agent to **"Set up SpannerCG"** (or invoke `/spannercg-setup` in Antigravity or `/spannercg:spannercg-setup` in Claude Code). It will verify your credentials and connect this machine to your team's Spanner instance.

You can also run setup directly from your terminal (recommended in sandboxed environments like Codex):

```bash
npx -y @google-cloud/spannercg@0.1.19 connect
```

SpannerCG hot-reloads `~/.config/spannercg/config.json` automatically — no agent restart is required after connecting.

## Example prompts

- *"How does a payment request reach the database?"*
- *"What depends on `OrderService.reserve`, and what breaks if I change it?"*
- *"Which repositories are indexed on our SpannerCG instance?"*
- *"In `acme/inventory`, how does a stock reservation get released when an order is cancelled?"*

## Documentation & License

- Full documentation: [cloudspannerecosystem/spannercg](https://github.com/cloudspannerecosystem/spannercg)
- Licensed under the [MIT License](LICENSE).
