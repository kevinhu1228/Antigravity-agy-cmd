<div align="center">

[简体中文](README.zh-CN.md) · **English**

<img src="assets/logo.svg" alt="agy-cmd logo" width="80" />

# agy-cmd

**Minimalist engineering-rule & auto-router plugin for Google Antigravity Desktop / IDE (v5 · pure Node.js 20+)**

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE) [![Glama MCP](https://glama.ai/mcp/servers/zou172866/Antigravity-agy-cmd/badges/score.svg)](https://glama.ai/mcp/servers/zou172866/Antigravity-agy-cmd) <sub>Legacy MCP server</sub>

[Quick Install](#quick-install) · [7 Core Switches](#7-core-switches) · [How to Update](#how-to-update) · [CLI Management](#cli-management)

</div>

---

## Highlights in v5.0.0

- **Pure Node.js 20+ single source**: drops Go dual-runtime builds and 6-platform archives in favor of one universal package (`agy-cmd-node-v5.0.6.zip`).
- **Single `SessionStart` hook**: zero per-tool or per-turn hot-path hooks, zero session state machines or transcript scans, zero token overhead when all switches are off.
- **7 opt-in engineering switches**: all default-off, toggled live in the right-hand Sidecar panel (`sidecar://agy-cmd/panel/`) and active on the next main session.
- **Mandatory Ed25519 + SHA-256 verified self-update**: both manual and scheduled background same-major updates enforce manifest signature and archive digest verification with atomic rollback.

---

## Quick Install

Requires **Node.js 20+**. Restart Antigravity after installation.

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v5.0.6/install.ps1 | iex
```

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v5.0.6/install.sh | sh
```

- **Offline SHA-256 ZIP**: download `agy-cmd-node-v5.0.6.zip` and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/zou172866/Antigravity-agy-cmd/releases/latest):
  - Windows: `.\install.ps1 --archive .\agy-cmd-node-v5.0.6.zip --checksums .\SHA256SUMS.txt`
  - macOS / Linux: `sh ./install.sh --archive ./agy-cmd-node-v5.0.6.zip --checksums ./SHA256SUMS.txt`
- **Upgrading from v4.1.0?** Make sure Antigravity can find Node.js 20 or later. Choose **Check for updates → Update now** in the original panel. Restart Antigravity and reopen the panel to finish. Your existing settings and local rules are preserved. If the old SHA-256 warning is still visible, check again. If GitHub rate-limits the check, retry later.

---

## 7 Core Switches

The **agy-cmd** panel (`sidecar://agy-cmd/panel/`) displays plain-language switch descriptions with a collapsible preview of the exact rules injected into the model. Settings are saved in `plugin_data/agy-cmd/settings.v5.json`.

1. **Reproduce Before Fix**: reproduce runtime bugs with isolated evidence before editing.
2. **Anti-Bloat Guard**: reuse existing tests, avoid low-frequency, low-risk special cases, and review full diffs before delivery.
3. **Confirm Requirements First**: restate the goal and scope and wait for confirmation before editing files, delegating, or requesting a review.
4. **Auto Dev Worktree**: create an isolated pure-Git `git worktree` before coding edits so the main workspace stays untouched; report verification evidence and merge back only after user confirmation.
5. **External Cross-Model Collaboration & Review**: read-only draft review, isolated pre-fix reproduction and post-change verification, plus (only after the user explicitly approves a plan that includes external coding/debugging collaboration) Orca-routed Codex collaboration in an isolated worktree. Panel provides 4 direct channels (`codex` / `auto` / `orca` / `custom`) with backward compatibility for legacy `claude` configs; see [the guide](skills/agy-cmd/references/external-review.md).
6. **Plan-High · Execute-Light**: dispatch built-in 1× `self` lightweight models (`flash` / `flash_lite` / `same_low`) after plan approval while the main session verifies all changes.
7. **Plain-Language Final Reply**: keep full technical depth during analysis and coding, and summarize the final reply in plain everyday language.

> **Scope note**: v5 removes `PreToolUse` / `PostToolUse` / `PreInvocation` / `Stop` hooks and `transcript.jsonl` scanning, so it does not perform per-tool hard blocks or Stop auto-retry loops. Subagents and workers are automatically skipped.

---

## How to Update

Starting with v5.0.4, the panel uses a dedicated 5.x update channel. If you have v5.0.0 through v5.0.3, update from your existing panel. Your update source and automatic installation preferences carry over.

- **In-panel update**: click **Check Update** in the right-hand panel and click **Update Now** when a signed release is available (supports Auto / Official / CN Mirror and opt-in silent same-major auto-install).
- **CLI upgrade**: re-run the one-line installer from [Quick Install](#quick-install).

---

## CLI Management

```bash
# Check install status and settings.v5.json
node skills/agy-cmd/scripts/setup-auto-router.mjs --status

# Toggle switches
node skills/agy-cmd/scripts/setup-auto-router.mjs --repro-before-fix on --anti-bloat-guard on
node skills/agy-cmd/scripts/setup-auto-router.mjs --confirm-requirements on --dev-worktree on --plain-explain on
node skills/agy-cmd/scripts/setup-auto-router.mjs --external-review on --external-reviewer codex --external-review-effort codex_63_ultra
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor on --light-executor-model flash

# Disable plugin (preserves all settings files)
node skills/agy-cmd/scripts/setup-auto-router.mjs --remove
```

See [commands.md](skills/agy-cmd/references/commands.md) for the command reference and [DEV_GUIDE.md](https://github.com/zou172866/Antigravity-agy-cmd/blob/main/docs/DEV_GUIDE.md) for development and verification.
