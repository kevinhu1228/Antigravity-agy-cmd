<div align="center">

[简体中文](README.zh-CN.md) · **English**

<img src="assets/logo.svg" alt="agy-cmd logo" width="80" />

# agy-cmd

**Guardrail & auto-router plugin for Google Antigravity Desktop / IDE: never stop on failing tests · fresh-perspective recovery · free-tier safe · no skipped approvals**

[![Clones](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/zou172866/repo-traffic-archive/main/badges/Antigravity-agy-cmd.json)](https://github.com/zou172866/Antigravity-agy-cmd)

[Quick Install](#quick-install) · [Features](#features) · [CLI Management](#cli-management)

</div>

---

## Why agy-cmd?

Tests are still failing, yet the agent politely announces "all done."
A free account hits a paid-only slash command and crashes mid-task.
Read-only Plan Mode blocks writing the plan file, so the agent tries to skip approval and edit code anyway.
Three patch attempts make the same bug worse, yet it keeps guessing in circles.

**`agy-cmd` puts guardrails around Google Antigravity Desktop / IDE.** Install once and let it watch silently in the background:

- **Scope-aware routing**: small edits run straight through, bigger changes ask for a plan first, and batch or multi-module tasks match native workflows automatically.
- **Stop-hook auto-retry**: when tests or build checks fail after an edit, the hook blocks early stop and keeps the agent fixing until green or the retry cap hits.
- **Fresh-perspective recovery**: repeated failures stop blind edits immediately. Free accounts dispatch a read-only investigator; Pro / Ultra accounts can auto-dispatch Boost subagents.
- **Hard approval guard**: when read-only Plan Mode blocks writing a plan file, the hook forces an inline plan in chat and blocks `exit_plan_mode` until you approve.
- **Free-tier protection**: paid-only commands stay off by default, and work runs sequentially in the main session to protect weekly quota.
- **Plan-High / Execute-Light 3-mode switch**: keep your high-reasoning standalone main session for architecture and planning, then delegate implementation and tests to the built-in `self` subagent (`flash` or `flash_lite`, 1× standard quota—avoiding custom-agent quota premiums) only when a built-in 6-dimension ROI gate clears (auto-skips native Orchestrator, trivial micro-edits, and tight debug loops; dispatches multi-file work on price spread, auto single-file edits at XHigh ≥60k / standard ≥100k, and same-tier isolation only at ≥120k).
- **Live Sidecar panel**: adjust retry caps, test gates, light-executor mode, account tier, and SHA-256 self-updates anytime from the right-hand panel.

## Quick Install

Requires **Google Antigravity Desktop**, **Node.js 20+**, and **Python 3.8+**.

Run the pinned one-line installer for your OS (downloads the official release ZIP and verifies its `SHA256SUMS.txt` digest before unpacking), then restart or reload your Antigravity window.

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v2.14.13/install.ps1 | iex
```

**macOS / Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v2.14.13/install.sh | sh
```

### Other Install Options

- **Offline stable ZIP (with SHA-256 verification)**: download the official ZIP and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/zou172866/Antigravity-agy-cmd/releases/latest):
  - Verify and install directly: `.\install.ps1 --archive .\agy-cmd-v2.14.13.zip --checksums .\SHA256SUMS.txt` (Windows) or `sh ./install.sh --archive ./agy-cmd-v2.14.13.zip --checksums ./SHA256SUMS.txt` (macOS / Linux).
  - Or extract and run `.\install.ps1` (Windows) / `sh ./install.sh` (macOS / Linux) inside the unpacked folder.
- **Manual Git clone** (a `.git` checkout inside `plugins/agy-cmd` disables Sidecar self-update to protect your working tree; update with `git pull` or use the one-line installer above):

```powershell
git clone https://github.com/zou172866/Antigravity-agy-cmd "$HOME\.gemini\config\plugins\agy-cmd"
python "$HOME\.gemini\config\plugins\agy-cmd\skills\agy-cmd\scripts\setup_auto_router.py" --install
```

On Linux / macOS / SSH hosts without a `python` symlink, replace `python` with `python3`. If installed via `agy plugin install` or Marketplace (`installedFrom`), update through Antigravity's plugin manager.

- **Standalone text rules only** (routing rules without Stop auto-retry or the Sidecar panel):

```bash
npx -y skills add zou172866/Antigravity-agy-cmd -g --all
python ~/.agents/skills/agy-cmd/scripts/setup_auto_router.py --install --standalone
```

## First Two Settings to Check

Out of the box, `agy-cmd` enables **Free-Tier Protection** and sets **Auto-Retry to 3 attempts**. Open the right-hand **agy-cmd Auto-Router** panel (or click `sidecar://agy-cmd/panel/` in chat) and confirm two settings:

1. **Auto-retry limit**: choose **Off (0)**, **Fixed count (1–50)**, or **Unlimited**.
2. **Account tier**: Google AI Pro / Ultra subscribers can switch to **Pro / Ultra** to enable automatic Boost dispatch on hard debugging tasks (such as deadlocks, race conditions, or memory leaks) and repeated failures. **Use Boost after plan approval** stays off by default. Turn it on if you also want clicking **Approve** or replying "implement the plan" to show `[agy-cmd → 计划获批，自动 Boost]` and dispatch `DeepCoder` / `DeepInvestigator` once (falling back to regular tools on invocation error, with deduplication across background-task wakeups).

## Features

### 1. Small tasks straight through, big changes planned first

- **1–2 files, explanations, or local lookups**: responds directly with zero banners or popups.
- **Ambiguous requests**: asks focused multiple-choice questions on blocking gaps (batching independent questions) before writing code.
- **3+ files or higher-risk edits**: drafts a plan and waits for your approval. In read-only Plan Mode, it writes the plan inline and blocks silent bypasses. For non-colliding multi-module or 5+ batch writes on paid App tiers, the plan embeds admission, lane/shard ownership, and the approved track (`[agy-cmd → /swarm]` or `[agy-cmd → /run-workflow]`) so approval launches directly (manual `/swarm execute our plan` remains supported); ordinary plans with post-approval Boost enabled get a single Boost dispatch while keeping `Stop` auto-retry state intact across background wakeups.
- **Focused side tasks & batch checks**: a self-contained investigation (such as tracing a call chain or checking a page) can go to one subagent. Checks across 5+ similar items run in batches by default; when a heavy candidate appears, the router checks tier on demand via `--tier --json`, and on paid App tiers read-only batch audits launch `/run-workflow` directly while write batches launch right after `/plan` approval.
- **Independent lanes & multi-day work**: non-colliding multi-module edits, multi-lens read-only reviews, or Best-of-N comparisons on paid App tiers clear the negative veto gate and Pre-flight, then launch `swarm` directly via explicit `agy-cmd` skill authorization (reading `swarm_pane` first when available in the runtime skill list; read-only launches immediately, write launches right after `/plan` approval, backed by 6 playbooks, Gemini 4 model pairing, and a pre-launch checklist). Free tiers, IDE sessions, and tightly coupled edits stay in the main session / Orchestrator; single hard failures fit `/boost`, and multi-day milestone migrations fit `/teamwork`. Active `/swarm` sessions and workers (including forked workers) are isolated by hooks so board collaboration and prompt prefix caching stay intact. [Command matrix](skills/agy-cmd/references/desktop-commands-matrix.md) · [Multi-agent & Swarm playbooks](skills/agy-cmd/references/multi-agent-playbooks.md)
- **Live web pages & interactive visuals**: launches the built-in browser or interactive UI renderer automatically.
- **Natural-language conversation compaction guidance**: recognizes requests like "compact this conversation" or "summarize and free up context" with zero steady-state overhead, providing a copyable `/compact` or `/compact <focus & next step>` command on supported App / CLI surfaces (avoiding redundant manual summaries while respecting the host boundary that plugins cannot auto-execute `/compact`), and falling back to a concise handoff summary / new-chat `@`-mention guide on IDE or disabled hosts.

### 2. Never stop while tests are failing

When you ask the agent to change code or fix a bug and verification fails, the `Stop` hook sends it back to investigate and fix until checks pass or your retry cap runs out.

For stricter enforcement, enable **Delivery Test Gate (run full tests before delivery)** in the panel (off by default, available on all tiers). Whenever a turn makes substantive source edits:

- **Custom verification command or detected project tests**: the full check suite (single commands or `&&` chains like `npm run typecheck && npm test`) must pass *after* the final edit before delivery. Missing checks trigger a reminder; failing checks loop within your retry budget. Unverified edits also carry over cleanly across `/compact` (skipping monorepo scopes that already passed and never reviving explicitly exempted turns).
- **No project tests and no custom command**: delivery is allowed conservatively without touching repo test setup, and the agent explicitly discloses missing test coverage at the end.
- **One-turn bypass**: add `skip tests` or `这次跳过测试` in your prompt to skip the gate for that turn.

In free mode, implementing an approved plan with source edits and a missed project check can also trigger one check reminder within your existing retry budget. Documentation edits, cancellations, and pending approvals never trigger it.

The hook lets the agent stop right away when:

- You only asked a question or ran read-only inspection (e.g., "why did this fail?" or "run tests to see").
- The agent just presented a plan and is waiting for approval.
- The agent stopped to ask for missing information.
- You manually clicked Stop.

To override the retry budget for a single turn, include `这次最多重试 5 次`, `这次一直重试`, or `这次不用重试` in your prompt.

### 3. Free-tier safety & stuck-loop recovery

- **Plan and quota**: Google restricts `/boost` and `/teamwork` to paid tiers, while `/swarm` and `/run-workflow` are open on all App tiers. In free mode, `agy-cmd` runs sequentially by default to conserve weekly quota; you can still invoke the latter two explicitly in supported App sessions. In the IDE or unknown hosts, routing stays safely in the main session. [Boost and plan comparison](https://antigravity.google/docs/boost/) · [Dynamic Workflows](https://antigravity.google/docs/dynamic-workflows/)
- **Optional pre-plan cold review & post-edit reconciliation**: available on all tiers and off by default: (1) **Pre-code plan cold review** dispatches at most 1 round of the built-in read-only `research` subagent (1× standard quota, zero chat history) before ≥3-file/high-risk plan approval or light-executor dispatch to surface hidden assumptions, missing requirements, and boundary contradictions (say `skip plan review` or `跳过计划审查` to bypass for one turn); (2) **Post-code blind review** reconciles every approved plan clause against the actual diff (`已实现 / 遗漏 / 偏离原方案`) while preserving test-assertion weakening audits, raw terminal evidence checks, and `Stop`-phase invocation enforcement (prompting at most once if `research` was skipped); (3) **External annotation revision guard** accurately classifies structured rejection/redline feedback (such as Plannotator exports) as revision-requested instead of approved, preventing accidental light-executor or Boost dispatch. If `research` is unavailable, the main agent notes the skip without blocking.
- **Stuck-loop circuit breaker**: on free plans (or with Boost off), 3 consecutive command failures or 2 edit-fail cycles pause blind edits and switch to read-only root-cause diagnosis. With paid Boost enabled, explicit hard debugging tasks, 3 consecutive command failures, or 3 edit-fail cycles (leaving Orchestrator's native 2-failure planner hand-back room to self-heal) dispatch `DeepInvestigator` / `DeepCoder` while the main session verifies the fix.

Historical design & architecture archive: [Routing research](https://github.com/zou172866/Antigravity-agy-cmd/blob/v2.14.13/docs/research/multi-agent-routing-best-practices.md) · [Free-tier v2.3 proposal](https://github.com/zou172866/Antigravity-agy-cmd/blob/v2.14.13/docs/proposals/free-tier-v2.3.md)

### 4. Sidecar panel & verified self-updates

- **Instant controls**: change retry caps, trigger scope, test gates, update source, and plan tier in the right-hand **agy-cmd** panel with immediate effect.
- **Ed25519 + SHA-256 self-updates**: click **Check Update** in the panel header anytime for a live fresh check against Ed25519-signed `latest.json` metadata (supporting `auto` / `official` / `cn` mirror sources with strict redirect allowlisting, in-place refresh if a newer release lands before install, and automatic rollback on failure). Background auto-check is on by default and can be disabled in the panel, via `--auto-update-check off`, or via `AGY_CMD_DISABLE_AUTO_UPDATE_CHECK=1`. Silent auto-install is **off by default**; when turned on, it only installs same-major releases with verified Ed25519 signatures and SHA-256 digests and trips a per-version circuit breaker on failure.
- **Restrained Star prompt**: click `★ Star` in the header anytime. After 3 successful auto-retry saves, a single dismissible reminder appears once and never returns once resolved.
- **Chat commands**: ask directly in chat to set auto-retry to 5, enable Boost, or compare built-in Antigravity desktop slash commands.

## CLI Management

You can inspect and configure `agy-cmd` from the terminal as well:

```bash
# Fast read-only query for plan tier, Boost flag, and configRev (no directory scan)
python skills/agy-cmd/scripts/setup_auto_router.py --tier --json

# Inspect plugin, panel, hook, and retry status
python skills/agy-cmd/scripts/setup_auto_router.py --status

# Configure auto-retry limit (off / 1..50 / infinite) and trigger scope (smart / all_failures / goal_only)
python skills/agy-cmd/scripts/setup_auto_router.py --auto-retry off
python skills/agy-cmd/scripts/setup_auto_router.py --auto-retry 5 --retry-scope smart
python skills/agy-cmd/scripts/setup_auto_router.py --auto-retry infinite

# Switch account tier and toggle post-plan Boost / fallbacks
python skills/agy-cmd/scripts/setup_auto_router.py --plan-tier free
python skills/agy-cmd/scripts/setup_auto_router.py --plan-tier paid --boost on
python skills/agy-cmd/scripts/setup_auto_router.py --boost-after-plan-approval on
python skills/agy-cmd/scripts/setup_auto_router.py --free-fallback on --plan-fallback on

# Reset cumulative auto-retry statistics without altering tier or Boost
python skills/agy-cmd/scripts/setup_auto_router.py --reset-stats

# Toggle Delivery Test Gate (off by default) and optionally configure a custom command
python skills/agy-cmd/scripts/setup_auto_router.py --delivery-test-gate on
python skills/agy-cmd/scripts/setup_auto_router.py --delivery-test-cmd "npm run typecheck && npm test"
python skills/agy-cmd/scripts/setup_auto_router.py --delivery-test-gate off

# Enable pre-code plan cold review (off by default; <=1 round of built-in 1x research before approval or light-exec dispatch)
python skills/agy-cmd/scripts/setup_auto_router.py --pre-plan-review on

# Enable one independent blind review (1x built-in research) after an approved plan or light-executor run on any tier (with approved plan-vs-diff clause reconciliation)
python skills/agy-cmd/scripts/setup_auto_router.py --free-plan-review on

# Configure Plan-High / Execute-Light mode (off / plan_approved / auto) and built-in 1x self tier (flash / flash_lite)
python skills/agy-cmd/scripts/setup_auto_router.py --light-executor plan_approved --light-executor-model flash
python skills/agy-cmd/scripts/setup_auto_router.py --light-executor auto --light-executor-model flash_lite
python skills/agy-cmd/scripts/setup_auto_router.py --light-executor off

# Toggle background automatic GitHub Releases check (on by default)
python skills/agy-cmd/scripts/setup_auto_router.py --auto-update-check off
python skills/agy-cmd/scripts/setup_auto_router.py --auto-update-check on

# Opt in to silent same-major + Ed25519/SHA-256 auto-updates (off by default) and choose update source (auto / official / cn)
python skills/agy-cmd/scripts/setup_auto_router.py --auto-update-install on
python skills/agy-cmd/scripts/setup_auto_router.py --auto-update-install off
python skills/agy-cmd/scripts/setup_auto_router.py --update-source auto

# Verify plugin bundle integrity and local sync
python skills/agy-cmd/scripts/setup_auto_router.py --sync-check

# Disable / remove plugin
python skills/agy-cmd/scripts/setup_auto_router.py --remove
```

Run the full test suite (Node + Python `-B`) and strict plugin validation (works from both a source checkout and an extracted release ZIP root):

```bash
npm test
python3 -B -m unittest discover -s test -p "test_*.py" -v
agy plugin validate --strict .
```

Source-repository maintainer checks (`scripts/` is intentionally excluded from release ZIPs):

```bash
npm run version:check
npm run pack:release
```
