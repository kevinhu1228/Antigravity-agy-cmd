<div align="center">

[简体中文](README.zh-CN.md) · **English**

<img src="assets/logo.svg" alt="agy-cmd logo" width="80" />

# agy-cmd

**Minimalist engineering-rule & auto-router plugin for Google Antigravity Desktop / IDE (v5 · pure Node.js 20+)**

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE) [![Glama MCP](https://glama.ai/mcp/servers/zou172866/Antigravity-agy-cmd/badges/score.svg)](https://glama.ai/mcp/servers/zou172866/Antigravity-agy-cmd) <sub>Legacy MCP server</sub>

[Quick Install](#quick-install) · [6 Core Switches](#6-core-switches) · [How to Update](#how-to-update) · [CLI Management](#cli-management)

</div>

---

## Highlights in v5.0.0

- **Pure Node.js 20+ single source**: drops Go dual-runtime builds and 6-platform archives in favor of one universal package (`agy-cmd-node-v5.0.5.zip`).
- **Single `SessionStart` hook**: zero per-tool or per-turn hot-path hooks, zero session state machines or transcript scans, zero token overhead when all switches are off.
- **6 opt-in engineering switches**: all default-off, toggled live in the right-hand Sidecar panel (`sidecar://agy-cmd/panel/`) and active on the next main session.
- **Mandatory Ed25519 + SHA-256 verified self-update**: both manual and scheduled background same-major updates enforce manifest signature and archive digest verification with atomic rollback.

---

## Quick Install

Requires **Node.js 20+**. Restart Antigravity after installation.

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v5.0.5/install.ps1 | iex
```

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v5.0.5/install.sh | sh
```

- **Offline SHA-256 ZIP**: download `agy-cmd-node-v5.0.5.zip` and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/zou172866/Antigravity-agy-cmd/releases/latest):
  - Windows: `.\install.ps1 --archive .\agy-cmd-node-v5.0.5.zip --checksums .\SHA256SUMS.txt`
  - macOS / Linux: `sh ./install.sh --archive ./agy-cmd-node-v5.0.5.zip --checksums ./SHA256SUMS.txt`
- **Upgrading from v4.1.0?** Make sure Antigravity can find Node.js 20 or later. Choose **Check for updates → Update now** in the original panel. Restart Antigravity and reopen the panel to finish. Your existing settings and local rules are preserved. If the old SHA-256 warning is still visible, check again. If GitHub rate-limits the check, retry later.

---

## 6 Core Switches

The **agy-cmd** panel (`sidecar://agy-cmd/panel/`) previews the exact text of each rule. The preview reflects the saved reviewer and executor settings in `plugin_data/agy-cmd/settings.v5.json`.

1. **Reproduce Before Fix**: reproduce runtime bugs with isolated evidence before editing.
2. **Anti-Bloat Guard**: reuse existing tests, avoid low-frequency special cases, and review full diffs before delivery.
3. **Confirm Requirements First**. Restate the goal and scope and wait for confirmation before editing files, delegating or requesting a review.
4. **External Cross-Model Review**. Request feedback on the draft plan and during verification, supporting read-only static review and real verification tests in an isolated worktree (optionally on a temp branch) or independent temp copy (never touching the main workspace or local config; forwards enabled first two rules verbatim). See [the review guide](skills/agy-cmd/references/external-review.md) for `auto`, `codex`, `claude`, `orca`, and `custom` options.
5. **Plan-High · Execute-Light**: dispatch built-in 1× `self` lightweight models (`flash` / `flash_lite` / `same_low`) after plan approval while the main session verifies all changes.
6. **Plain-Language Final Reply**: keep full technical depth during analysis and coding, and summarize the final reply in plain everyday language.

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
node skills/agy-cmd/scripts/setup-auto-router.mjs --confirm-requirements on --plain-explain on
node skills/agy-cmd/scripts/setup-auto-router.mjs --external-review on --external-reviewer codex --external-review-effort codex_63_ultra
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor on --light-executor-model flash

# Disable plugin (preserves all settings files)
node skills/agy-cmd/scripts/setup-auto-router.mjs --remove
```

See [commands.md](skills/agy-cmd/references/commands.md) for the command reference and [DEV_GUIDE.md](https://github.com/zou172866/Antigravity-agy-cmd/blob/main/docs/DEV_GUIDE.md) for development and verification.
