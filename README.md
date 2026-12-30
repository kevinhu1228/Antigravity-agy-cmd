<div align="center">

[简体中文](README.zh-CN.md) · **English**

<img src="assets/logo.svg" alt="agy-cmd logo" width="80" />

# agy-cmd

**Guardrail & auto-router plugin for Google Antigravity Desktop / IDE: never stop on failing tests · fresh-perspective recovery · free-tier safe · no skipped approvals**

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)
[![Glama MCP](https://glama.ai/mcp/servers/zou172866/Antigravity-agy-cmd/badges/score.svg)](https://glama.ai/mcp/servers/zou172866/Antigravity-agy-cmd)
[![Clones](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/zou172866/repo-traffic-archive/main/badges/Antigravity-agy-cmd.json)](https://github.com/zou172866/Antigravity-agy-cmd)
[![Sponsor](https://img.shields.io/badge/Sponsor-❤_Support-ec4899.svg)](#sponsors--support)
[![QQ Group](https://img.shields.io/badge/QQ_Group-1131633447-12B7F5.svg)](#community--custom-workflows)
[![Contact](https://img.shields.io/badge/Custom_MCP_&_Consulting-mr.prj%40qq.com-07c160.svg)](#community--custom-workflows)

[Quick Install](#quick-install) · [How to Update](#how-to-update) · [Features](#features) · [Recent Updates](#recent-updates) · [Sponsors](#sponsors--support) · [Community & Consulting](#community--custom-workflows) · [Pair with agy-dart](https://github.com/zou172866/Antigravity-agy-dart) · [CLI Management](#cli-management)

</div>

---

## Quick Install

If the main branch is ahead of the [latest release](https://github.com/zou172866/Antigravity-agy-cmd/releases/latest), use the installation commands for that release.

Use the pinned installer for **Windows, macOS or Linux on x64 or ARM64**. It selects the matching Go ZIP and verifies its SHA-256 checksum. macOS and Linux need `unzip`. Restart Antigravity after installation. The portable ZIP and source checkout still require Node.js 20+.

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v4.1.0/install.ps1 | iex
```

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v4.1.0/install.sh | sh
```

**Active immediately after reload:** **Free-Tier Protection**, **Auto-Retry (3×)**, and the zero-quota **Anti-Shortcut Integrity Guard** turn on by default—failing tests, fake-green masking (`|| true`), or unimplemented stubs bounce the agent back to fix instead of stopping early, and the right-hand **agy-cmd Auto-Router** panel (`sidecar://agy-cmd/panel/`) opens live controls.

<details>
<summary>Other install options (offline SHA-256 ZIP, Git clone, standalone rules, optional MCP stdio)</summary>

- **Offline stable ZIP (with SHA-256 verification)**: download the official ZIP and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/zou172866/Antigravity-agy-cmd/releases/latest):
  - The example uses the portable package. To install Go, substitute a matching filename such as `agy-cmd-v4.0.2-windows-amd64.zip` or `agy-cmd-v4.0.2-darwin-arm64.zip`. Run `.\install.ps1 --archive .\agy-cmd-v4.1.0.zip --checksums .\SHA256SUMS.txt` (Windows) or `sh ./install.sh --archive ./agy-cmd-v4.1.0.zip --checksums ./SHA256SUMS.txt` (macOS / Linux).
  - Or extract and run `.\install.ps1` (Windows) / `sh ./install.sh` (macOS / Linux) inside the unpacked folder.
- **Manual Git clone** (a `.git` checkout inside `plugins/agy-cmd` disables Sidecar self-update to protect your working tree; update with `git pull` or use the one-line installer above):

```powershell
git clone https://github.com/zou172866/Antigravity-agy-cmd "$HOME\.gemini\config\plugins\agy-cmd"
node "$HOME\.gemini\config\plugins\agy-cmd\skills\agy-cmd\scripts\setup-auto-router.mjs" --install
```

If installed via `agy plugin install` or Marketplace (`installedFrom`), update through Antigravity's plugin manager.

- **Standalone text rules only** (routing rules without Stop auto-retry or the Sidecar panel):

```bash
npx -y skills add zou172866/Antigravity-agy-cmd -g --all
node ~/.agents/skills/agy-cmd/scripts/setup-auto-router.mjs --install --standalone
```

- **Optional standalone MCP stdio server** (for external MCP clients or registry inspection; not auto-mounted inside Antigravity Desktop so chat sessions incur zero `<mcp_servers>` prefix overhead): run `node mcp/server.mjs` from a Git clone (add `--sandbox-tmp` for isolated `/tmp` state).

</details>

## How to Update

**Moving from v2 to Go**  Finish active work, back up settings and sessions, rerun the [pinned installer](#quick-install), then restart Antigravity. Reuse any custom directory options and keep session data outside the plugin directory. Major versions require an explicit update. Updating from the v2 panel keeps the portable Node.js channel.

- **Option 1: One-click update in the side panel (Recommended)**: Open the right-hand **agy-cmd Auto-Router** panel, click **Check Update**, and click **Update Now** when a newer version appears. Switch **Auto / Official / CN Mirror** if downloads are slow; background update checks are on by default, and **Silent Auto-Update** (same-major only) can be enabled on demand. Silent updates require an Ed25519-signed manifest and a verified ZIP digest. Failed replacements trigger rollback.
- **Option 2: Re-run the one-line install command**: Run the pinned PowerShell or Shell one-liner from [Quick Install](#quick-install) again to upgrade in place, then reload Antigravity.
- **Special setups & fallbacks**:
  - **Manual `git clone` install**: When `.git` exists in `plugins/agy-cmd`, in-panel self-update disables itself to protect your checkout. Run `git pull` followed by `node skills/agy-cmd/scripts/setup-auto-router.mjs --install`.
  - **`agy plugin install` / Marketplace**: Update through Antigravity's built-in plugin manager.
  - **Offline update**: Download the official ZIP and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/zou172866/Antigravity-agy-cmd/releases/latest) and run the `--archive` / `--checksums` installer command in the collapsible install block above.
  - **Upgrading from `<= v2.8.1`**: If an older in-panel updater reports `incomplete` when jumping across major changes, run Option 2's one-line installer once to catch up cleanly.

## Why agy-cmd?

Coding agents still announce "all done" on red tests, mask failures with `|| true` or weakened assertions, skip approval when read-only Plan Mode blocks disk writes, loop blindly on the same bug, or crash free accounts on paid-only commands. **`agy-cmd` runs silently in the background to prevent all of these:**

- **Scope-aware routing**: small edits run straight through; ≥3 files or risky changes wait for a plan; batch and multi-module tasks match native workflows.
- **Stop-hook auto-retry**: failing tests or builds block early stop and keep the agent fixing until green or the retry cap hits.
- **Anti-shortcut Integrity Guard & Strict Delivery**: blocks fake-green test masking, weakened assertions, executable stubs, and zero-edit false completions at zero extra quota; opt-in **Strict Delivery Mode** combines test gates with bounded independent blind review.
- **Fresh-perspective recovery**: repeated failures stop blind edits immediately—switching to read-only diagnosis on free tiers or Boost subagents on Pro / Ultra.
- **Hard approval & free-tier guards**: forces inline plans and blocks `exit_plan_mode` bypasses in read-only Plan Mode, while keeping paid-only commands off by default.
- **Plan-High / Execute-Light and the side panel**. Select a mode and a built-in `self` tier (`flash`, `flash_lite`, or `same_low`) in the right-hand panel. Light execution is off by default.
- **Block automatic subagents**. Turn on **禁止自动调用子智能体** under account and plan settings to require an explicit request in the current turn. This covers same-model agents, light execution, Boost, debugging, reviews, teams and workflows. “Use a subagent to check the tests” authorizes one attempt. A failure returns the work to the main session. Plan approval, “continue” and usage questions grant no permission. Required reviews remain pending and test gates still apply. This switch is off by default and preserves your other preferences.

## First Two Settings to Check

Open the right-hand **agy-cmd Auto-Router** panel (or click `sidecar://agy-cmd/panel/` in chat) to confirm:

1. **Auto-retry limit**: **Off (0)**, **Fixed count (1–50, default 3)**, or **Unlimited**.
2. **Account tier**: Google AI Pro / Ultra subscribers can switch to **Pro / Ultra** to enable automatic Boost dispatch on hard debugging tasks (deadlocks, race conditions, memory leaks) and repeated failures. **Use Boost after plan approval** stays off by default; turning it on shows `[agy-cmd → 计划获批，自动 Boost]` and dispatches `DeepCoder` / `DeepInvestigator` once when you approve a plan (falling back cleanly on invocation error, deduplicated across background wakeups).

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

### 3. Anti-Shortcut Integrity Guard & Strict Delivery

- **Anti-Shortcut Integrity Guard (on by default, 0 extra quota)**: Deterministic local hooks catch four common agent shortcuts without spending extra tokens (toggle in the panel or via `--integrity-guard off`):
  - **Blocks fake-green test commands**: Hard-blocks shell/PowerShell exit-code masking around test runs (`|| true`, `; exit 0`, `; $LASTEXITCODE = 0`, `| cat`, etc.).
  - **Guards tests & configs from quiet tampering**: Prompts for confirmation if the agent tries to weaken assertions, relax failing tests, edit test files indirectly via shell, or tamper with test/lint configs (`package.json`, Jest/Vitest/ESLint/Pytest).
  - **Blocks unimplemented stubs**: Catches newly added `NotImplementedError`, `unimplemented!()`, or `panic("not implemented")` placeholders before delivery (exempting legitimate abstract interfaces, comments, or explicit scaffolding requests).
  - **Catches zero-edit false completions**: Blocks direct-fix turns that claim completion without editing any files or running mutating work, and keeps monorepo package scopes and filtered test subsets strictly separated from full passes.
- **Strict Delivery Mode (off by default, available on all tiers)**: Turn on **Strict Delivery Mode** in the panel (or run `--strict-delivery on`) for unified end-to-end verification:
  - **Unified delivery test gate**: Automatically enforces test verification before delivery without overwriting your saved gate settings or custom command.
  - **Bounded independent blind review**: Automatically arms built-in read-only `research` (1× standard quota; 1 initial pass + up to 2 fix-and-re-review cycles) when a turn modifies `>= 2` source files, covers multiple items, or leaves untested scopes. Hooks inject host-verified ground truth (original request, confirmed edited files, and verification summary) to prevent drift or forged claims; any follow-up edit invalidates earlier passes until re-verified. Say `跳过盲审` to exempt a single turn.

### 4. Free-tier safety & stuck-loop recovery

- **Plan and quota**: Google restricts `/boost` and `/teamwork` to paid tiers, while `/swarm` and `/run-workflow` are open on all App tiers. In free mode, `agy-cmd` runs sequentially by default to conserve weekly quota; you can still invoke the latter two explicitly in supported App sessions. In the IDE or unknown hosts, routing stays safely in the main session. [Boost and plan comparison](https://antigravity.google/docs/boost/) · [Dynamic Workflows](https://antigravity.google/docs/dynamic-workflows/)
- **Plan-High / Execute-Light** offers three modes (off, after plan approval, and automatic). Auto keeps small edits, read-only requests, tight debugging loops and unclear work in the main session. File count or context length alone cannot trigger delegation. Multiple targets also need explicit implementation or test work. Single-file work needs both development and tests, plus at least 60k context at XHigh or 100k otherwise. Same-tier isolation still requires 120k. Native Orchestrator skips this route.
- **Flash reuse**. In auto and approved-plan modes, follow-up edits and rechecks prefer the confirmed `flash` worker via `send_message`. New tasks or missing worker history use normal dispatch. If the worker is unavailable or delivery is explicitly rejected, try one replacement, then finish in the main session if it fails. Wait on uncertain delivery to avoid duplicate writers. Independent reviews still use read-only `research`. Session reuse does not guarantee cache hits.
- **Dispatch badges** should appear only after a confirmed launch or delivery to an existing worker. The main session verifies edits and test results. Planning, handoff and verification add overhead, so time and quota savings vary by task.
- **Same-model execution**. Select `same_low` to request the current model's exact Low option, including Gemini Helium. High and Extra can step down. Medium and Low require ≥120k for isolation. Minimal stays in the main session. If no matching Low is available, the main session finishes and explains why. The default remains `flash`.
- **Optional pre-plan cold review & post-edit reconciliation**: available on all tiers and off by default: (1) **Pre-code plan cold review** dispatches at most 1 round of the built-in read-only `research` subagent (1× standard quota, zero chat history) before ≥3-file/high-risk plan approval or light-executor dispatch to surface hidden assumptions, missing requirements, and boundary contradictions (say `skip plan review` or `跳过计划审查` to bypass for one turn); (2) **Post-code blind review** reconciles every approved plan clause against the actual diff (`已实现 / 遗漏 / 偏离原方案`) while preserving test-assertion weakening audits, raw terminal evidence checks, and `Stop`-phase invocation enforcement (prompting at most once if `research` was skipped); (3) **External annotation revision guard** accurately classifies structured rejection/redline feedback (such as Plannotator exports) as revision-requested instead of approved, preventing accidental light-executor or Boost dispatch. If `research` is unavailable, the main agent notes the skip without blocking.
- **Stuck-loop circuit breaker**: on free plans (or with Boost off), 3 consecutive command failures or 2 edit-fail cycles pause blind edits and switch to read-only root-cause diagnosis. With paid Boost enabled, explicit hard debugging tasks, 3 consecutive command failures, or 3 edit-fail cycles (leaving Orchestrator's native 2-failure planner hand-back room to self-heal) dispatch `DeepInvestigator` / `DeepCoder` while the main session verifies the fix.

Historical design & architecture archive: [Routing research](https://github.com/zou172866/Antigravity-agy-cmd/blob/v4.1.0/docs/research/multi-agent-routing-best-practices.md) · [Free-tier v2.3 proposal](https://github.com/zou172866/Antigravity-agy-cmd/blob/v4.1.0/docs/proposals/free-tier-v2.3.md)

### 5. Sidecar panel & verified self-updates

- **Instant controls**: change retry caps, trigger scope, test gates, Integrity Guard, Strict Delivery Mode, update source, and plan tier in the right-hand **agy-cmd** panel with immediate effect.
- **One-click verified updates**: click **Check Update** in the panel header anytime for a live check and one-click upgrade (with CN mirror switching and automatic rollback; see [How to Update](#how-to-update)). Background auto-check is on by default (`--auto-update-check off` or `AGY_CMD_DISABLE_AUTO_UPDATE_CHECK=1` to disable); silent same-major auto-install is off by default.
- **Restrained Star prompt**: click `★ Star` in the header anytime. After 3 successful auto-retry saves, a single dismissible reminder appears once and never returns once resolved.
- **Chat commands**: ask directly in chat to set auto-retry to 5, enable Boost, or compare built-in Antigravity desktop slash commands.

## CLI Management

**Native ZIP**  From the plugin root run `.\hooks\agy-cmd.exe --status` on Windows or `./hooks/agy-cmd --status` on macOS and Linux. Substitute that executable for `node skills/agy-cmd/scripts/setup-auto-router.mjs` in the examples below. The `mcp` subcommand starts the optional server. Legacy Node and Python commands still forward to the native runtime.

```bash
# Fast read-only query for plan tier, Boost flag, and configRev (no directory scan)
node skills/agy-cmd/scripts/setup-auto-router.mjs --tier --json

# Inspect plugin, panel, hook, and retry status
node skills/agy-cmd/scripts/setup-auto-router.mjs --status

# Configure auto-retry limit (off / 1..50 / infinite) and trigger scope (smart / all_failures / goal_only)
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-retry off
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-retry 5 --retry-scope smart
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-retry infinite

# Switch account tier and toggle post-plan Boost / fallbacks
node skills/agy-cmd/scripts/setup-auto-router.mjs --plan-tier free
node skills/agy-cmd/scripts/setup-auto-router.mjs --plan-tier paid --boost on
node skills/agy-cmd/scripts/setup-auto-router.mjs --boost-after-plan-approval on
node skills/agy-cmd/scripts/setup-auto-router.mjs --free-fallback on --plan-fallback on

# Reset cumulative auto-retry statistics without altering tier or Boost
node skills/agy-cmd/scripts/setup-auto-router.mjs --reset-stats

# Toggle Delivery Test Gate (off by default) and optionally configure a custom command
node skills/agy-cmd/scripts/setup-auto-router.mjs --delivery-test-gate on
node skills/agy-cmd/scripts/setup-auto-router.mjs --delivery-test-cmd "npm run typecheck && npm test"
node skills/agy-cmd/scripts/setup-auto-router.mjs --delivery-test-gate off

# Toggle Anti-Shortcut Integrity Guard (default on, 0 extra quota) & Strict Delivery Mode (default off)
node skills/agy-cmd/scripts/setup-auto-router.mjs --integrity-guard on
node skills/agy-cmd/scripts/setup-auto-router.mjs --strict-delivery on
node skills/agy-cmd/scripts/setup-auto-router.mjs --strict-delivery off

# Enable pre-code plan cold review (off by default; <=1 round of built-in 1x research before approval or light-exec dispatch)
node skills/agy-cmd/scripts/setup-auto-router.mjs --pre-plan-review on

# Enable one independent blind review (1x built-in research) after an approved plan or light-executor run on any tier (with approved plan-vs-diff clause reconciliation)
node skills/agy-cmd/scripts/setup-auto-router.mjs --free-plan-review on

# Configure Plan-High / Execute-Light mode (off / plan_approved / auto) and built-in 1x self tier (flash / flash_lite / same_low)
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor plan_approved --light-executor-model flash
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor auto --light-executor-model flash_lite
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor auto --light-executor-model same_low
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor off

# Toggle background automatic GitHub Releases check (on by default)
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-update-check off
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-update-check on

# Opt in to silent same-major + Ed25519/SHA-256 auto-updates (off by default) and choose update source (auto / official / cn)
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-update-install on
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-update-install off
node skills/agy-cmd/scripts/setup-auto-router.mjs --update-source auto

# Verify plugin bundle integrity and local sync
node skills/agy-cmd/scripts/setup-auto-router.mjs --sync-check

# Disable / remove plugin
node skills/agy-cmd/scripts/setup-auto-router.mjs --remove
```

Run the Node compatibility tests and the official plugin validator. To test the native runtime from a source checkout, run `go test ./...` and follow the [verification guide](https://github.com/zou172866/Antigravity-agy-cmd/blob/v4.1.0/docs/go-runtime/verification.md).

```bash
npm test
agy plugin validate --strict .
```

Source-repository maintainer checks (`scripts/` is intentionally excluded from release ZIPs):

```bash
npm run version:check
npm run prefix:budget
npm run pack:release
```

---

## Recent Updates

See [GitHub Releases](https://github.com/zou172866/Antigravity-agy-cmd/releases) for full release history and verified packages.

### v4.1.0

#### What's changed

- **Confirm Requirements Before Editing (opt-in, off by default):** Before making code changes, the agent briefly restates your goal, scope, and expected result so you can catch misunderstandings early. Works standalone with no extra tools required, and respects explicit instructions to execute directly.
- **External Cross-Model Review (opt-in, off by default):** Add a read-only second opinion on multi-file plans and post-edit diffs from another model, while keeping all code execution and test verification on agy-cmd's existing workflow.
- **Flexible reviewer routing and reasoning effort:** Choose Auto detection, Codex CLI, Claude Code CLI, or Orca CLI as the read-only reviewer, and pick between maximum supported reasoning effort (default, auto-detected without overwriting local CLI config), CLI default, or explicit Codex 6.3 Ultra with safe fallback.
- **Consistent configuration everywhere:** All new switches and options are available in the Sidecar panel, Node/Go CLI, standalone rule install, and optional MCP configuration tool.

#### How to update

Finish active tasks, select **Check Update** and **Update Now** in the panel, then restart Antigravity. A normal v4 update preserves your existing settings (both new switches stay off until you turn them on). When upgrading from v3, back up settings and sessions and confirm the update manually. Use the plugin manager for managed installations. For offline updates, download the platform ZIP and `SHA256SUMS.txt` from the same release and follow the installation instructions.

#### English Summary

- Added two opt-in, default-off switches: Confirm Requirements Before Editing and External Cross-Model Review (read-only plan and diff review).
- Supports Auto / Codex / Claude / Orca read-only review routing and three reasoning-effort modes (max supported, CLI default, Codex 6.3 Ultra) without modifying user CLI config files.
- Keeps settings schema at v3 with full parity across Sidecar panel, Node/Go runtimes, CLI flags, and MCP schema.

<details>
<summary>Technical Details & Verification</summary>

Adds `confirmRequirementsEnabled`, `externalReviewEnabled`, `externalReviewer` (`auto|codex|claude|orca`), and `externalReviewEffort` (`max|default|codex_63_ultra`) to settings v3 with full JS/Go SessionStart byte-for-byte parity, CLI parity (34 flags), Sidecar panel controls + conflict hints, and MCP tool schema updates. Verified on Windows x64 (`npm test`, `go test ./...`, `scripts/native/verify-all.mjs`, `npm run prefix:budget`, `npm run version:check`, and `agy plugin validate --strict`). Packages include a portable ZIP and x64 and ARM64 builds for Windows, macOS, and Linux.

</details>

### v4.0.2

#### What's changed

- Asking the AI to explain “forbid subagents” and “allow subagents” on separate quoted lines keeps the current delegation setting.
- Questions about why a quoted rule forbids delegation or how it allows delegation are less likely to change permissions.
- Instructions to allow or forbid subagents still take effect on a new line after the quoted list.

#### How to update

Finish active tasks, select **Check Update** and **Update Now** in the panel, then restart Antigravity. A normal update preserves settings. When upgrading from v3, back up settings and sessions and confirm the update manually. Use the plugin manager for managed installations. For offline updates, download the platform ZIP and `SHA256SUMS.txt` from the same release and follow the installation instructions.

#### English Summary

- Quoting several delegation rules for explanation is less likely to change permissions.
- Explicit instructions on a new line after the list still apply. No extra model call is required.

<details>
<summary>Technical Details & Verification</summary>

The Go runtime uses local checks for quoted lines, paragraph breaks and questions. Regression tests cover quoted lists, follow-up questions and explicit instructions to allow or forbid delegation. Verification runs on Windows x64. Packages include a portable ZIP and x64 and ARM64 builds for Windows, macOS and Linux.

</details>

### v4.0.1

#### What's changed

- The Go runtime handles more questions about repairs and more quoted examples without treating them as permission to edit or delegate.
- New retry limits, restored test requirements and delegation restrictions take effect earlier during a task. An old cancellation is less likely to stop a new request.
- Verification checks distinguish real results from empty runs, test listings and printed summaries.
- The panel explains rate limits, denied tool permissions, pending replies and completed goals.

#### How to update

Upgrading from v3 requires manual confirmation. Finish active tasks and back up settings and sessions. Select **Check Update** and **Update Now** in the panel, then restart Antigravity. A normal update preserves settings. Use the plugin manager for managed installations. For offline updates, download the platform ZIP and `SHA256SUMS.txt` from the same release and follow the installation instructions.

#### English Summary

- The Go runtime distinguishes more repair questions and quoted examples from instructions to act.
- Retry limits and withdrawn permissions take effect while work is still running.
- Empty test runs and printed reports no longer count as passing tests in the covered cases.
- The panel explains more reasons why work stopped. Upgrading from v3 requires a manual update.

<details>
<summary>Technical Details & Verification</summary>

Windows x64 regression checks cover the Go runtime, Node.js compatibility tests, frozen replays, prefix budget and plugin manifest. Packages include the portable ZIP and x64 and ARM64 builds for Windows, macOS and Linux. Native execution on every target remains unverified.

</details>

### v3.3.1

#### What's changed

- Clarified the opt-in **回复前白话提醒** reminder so reasoning, debugging, coding, and verification keep full technical depth while only the final user-facing reply switches to plain everyday language.
- Updated the side-panel helper description to make this boundary clear without changing any settings keys, hooks, or runtime behavior.

#### How to update

In the v3 side panel, select **检查更新** and then **立即更新**. Your existing settings are preserved. If you installed through a plugin manager, update there. For offline installation, download the matching ZIP and `SHA256SUMS.txt` from the same release.

#### English Summary

- Scoped the opt-in plain-language reminder strictly to final user-facing responses so internal reasoning, debugging, coding, and verification stay at full technical depth.
- Synced the side-panel description to match while preserving all existing settings and hook behavior.

<details>
<summary>Technical Details & Verification</summary>

Windows x64 verification covered 21 Go packages (`go vet` + `go test -count=1 ./...`), 319 pure-Node tests (`npm test`), prefix budget (`rules/AGENTS.md` unchanged at 1778/1800 B, `SKILL.md` 7193/7400 B), strict plugin manifest validation, and full native + frozen replay verification. The release includes a portable ZIP, x64 and ARM64 packages for Windows, macOS and Linux, and `SHA256SUMS.txt`.

</details>

### v3.3.0

#### What's changed

- Added an opt-in **回复前白话提醒** switch in the side panel (off by default). When enabled, it sends a concise plain-language reminder right before each new user reply so the model explains changes in clear, everyday language.
- Fires strictly once per genuine new user turn and merges cleanly into a single message if another routing notice is already present; mid-turn tool callbacks, background wakeups, automatic retry continuations, bare `/compact`, empty plan-approval clicks, subagents, and silent mode are skipped without disrupting existing reviews.
- Standalone CLI updates preserve the new toggle cleanly across unrelated setting changes, with zero always-on prefix overhead when disabled.

#### How to update

In the v3 side panel, select **检查更新** and then **立即更新**. Your existing settings are preserved. If you installed through a plugin manager, update there. For offline installation, download the matching ZIP and `SHA256SUMS.txt` from the same release.

#### English Summary

- Added an opt-in side-panel toggle (**Plain-Language Reminder Before Reply**) that injects a concise plain-language reminder once per genuine new user turn.
- Skipped mid-turn callbacks, background wakeups, bare `/compact`, empty approval clicks, subagents, and silent mode while preserving standalone CLI fallback settings.

<details>
<summary>Technical Details & Verification</summary>

Windows x64 verification covered 21 Go packages (`go vet` + `go test -count=1 ./...`), 319 pure-Node tests (`npm test`), 30 CLI flags across 153 direct CLI parity calls (`scripts/native/cli-parity.mjs`), prefix budget (`rules/AGENTS.md` unchanged at 1778/1800 B, `SKILL.md` 7193/7400 B), strict plugin manifest validation, and full native + frozen replay verification. The release includes a portable ZIP, x64 and ARM64 packages for Windows, macOS and Linux, and `SHA256SUMS.txt`.

</details>

### v3.2.2

#### What's changed

- Simplified the side-panel descriptions for **缺陷先复现** and **反过度设计** into concise plain Chinese so they read cleanly in the narrow sidebar, while keeping the injected SessionStart discipline rules and toggle-off notices intact.

#### How to update

In the v3 side panel, select **检查更新** and then **立即更新**. Your existing settings are preserved. If you installed through a plugin manager, update there. For offline installation, download the matching ZIP and `SHA256SUMS.txt` from the same release.

#### English Summary

- Tightened the side-panel helper descriptions for both engineering discipline toggles into concise plain-language lines without changing the underlying rules or settings contract.

<details>
<summary>Technical Details & Verification</summary>

Windows x64 verification covered 21 Go packages (`go vet` + `go test -count=1 ./...`), 318 pure-Node tests (`npm test`), prefix budget (`rules/AGENTS.md` unchanged at 1778/1800 B, `SKILL.md` 7193/7400 B), strict plugin manifest validation, and full native + frozen replay verification. The release includes a portable ZIP, x64 and ARM64 packages for Windows, macOS and Linux, and `SHA256SUMS.txt`.

</details>

### v3.2.1

#### What's changed

- Refined the opt-in **缺陷先复现** switch so runtime behavior conclusions are symmetric: for the tested scenario, failing evidence confirms a defect, passing evidence confirms expected behavior, and read-only reasoning or insufficient evidence remains inconclusive without editing code.
- Clarified the static-vs-runtime boundary (pure static facts rely on direct source inspection or static checks instead of redundant scripts), prioritized reusing existing unit tests with disposable ad-hoc probes, and marked blocked high-risk source-only items as statically confirmed pending verification.
- Updated the side-panel helper description to match the refined next-session rule while keeping all existing settings keys, CLI flags, and MCP schemas unchanged.

#### How to update

In the v3 side panel, select **检查更新** and then **立即更新**. Your existing settings are preserved. If you installed through a plugin manager, update there. For offline installation, download the matching ZIP and `SHA256SUMS.txt` from the same release.

#### English Summary

- Tightened the opt-in **Reproduce Before Fixing** switch into a symmetric runtime evidence rule (fail confirms defect, pass confirms tested behavior, read-only or insufficient evidence stays inconclusive).
- Separated static facts from runtime tests, prioritized reusing unit tests while keeping ad-hoc probes disposable, and kept the existing two-switch public contract unchanged.

<details>
<summary>Technical Details & Verification</summary>

Windows x64 verification covered 21 Go packages (`go vet` + `go test -count=1 ./...`), 318 pure-Node tests (`npm test`), prefix budget (`rules/AGENTS.md` unchanged at 1778/1800 B, `SKILL.md` 7193/7400 B), strict plugin manifest validation, and full native + frozen replay verification. The release includes a portable ZIP, x64 and ARM64 packages for Windows, macOS and Linux, and `SHA256SUMS.txt`.

</details>

### v3.2.0

#### What's changed

- Added two opt-in engineering discipline switches in the side panel, CLI, and MCP: **缺陷先复现** (reproduce bugs before fixing) and **反过度设计** (minimal defense for verified high-risk issues, justify new branches, and review full diffs before delivery). Both default to off and work across any workspace.
- Enabled switches inject once at the start of each new main session as a single merged message, leaving the always-on prefix unchanged and avoiding per-turn repetition. Turning a switch off does not retract rules already injected into the current session.
- Standalone CLI updates now keep both new switches and the existing explicit-subagents restriction intact across unrelated changes, and first-run onboarding is claimed atomically across both runtimes without suppressing enabled discipline rules on lock contention.

#### How to update

In the v3 side panel, select **检查更新** and then **立即更新**. Your existing settings are preserved. If you installed through a plugin manager, update there. For offline installation, download the matching ZIP and `SHA256SUMS.txt` from the same release.

#### English Summary

- Added two opt-in engineering discipline toggles (**Reproduce Before Fixing** and **Anti-Over-Engineering**) that apply once per new main session across any workspace.
- Exposed both toggles consistently across the side panel, CLI flags, and optional MCP configuration tool without adding always-on prefix overhead.
- Preserved existing preferences during standalone CLI fallback writes and aligned atomic first-run onboarding claim behavior between Go and Node runtimes.

<details>
<summary>Technical Details & Verification</summary>

Windows x64 verification covered 21 Go packages (`go vet` + `go test -count=1 ./...`), 318 pure-Node tests (`npm test`), 30 CLI flags across 153 direct CLI parity calls (`scripts/native/cli-parity.mjs`), prefix budget (`rules/AGENTS.md` unchanged at 1778/1800 B, `SKILL.md` 7193/7400 B), strict plugin manifest validation, and full native + frozen replay verification. The release includes a portable ZIP, x64 and ARM64 packages for Windows, macOS and Linux, and `SHA256SUMS.txt`.

</details>

### v3.1.1

#### What's changed

- Long updates keep their lock while the owner is alive. Concurrent hooks can make independent policy decisions during cleanup.
- The updater checks package layout, startup files and event handlers before replacing an installation. Windows update checks now handle short paths consistently.
- Run checks joined by `&&` separately. Reminders list only the outstanding checks.
- URL edits and code changes before trailing comments now count as source changes. Batch edits are checked per file, and fixes to placeholders are verified in the original subdirectory.
- Each command in a batch is checked for test file changes. Progress messages in commands such as `npm test && echo ok && npm run build` no longer trigger a false alarm.

#### How to update

In the v3 side panel, select **检查更新** and then **立即更新**. Your settings are preserved. If you installed through a plugin manager, update there. For offline installation, download the matching ZIP and `SHA256SUMS.txt` from the same release.

#### English Summary

- Keep active updates protected and reject incomplete packages before installation.
- Count successful checks separately in a verification chain, and catch code changes inside URL strings.
- Check each command in a batch for test changes while allowing progress messages in a successful command chain.

<details>
<summary>Technical Details & Verification</summary>

Windows x64 verification covered 21 Go packages, 315 Node tests, 147 direct CLI calls and seven frozen replay suites. The release includes a portable ZIP, x64 and ARM64 packages for Windows, macOS and Linux, and a checksum file.

</details>

### v3.1.0

#### What's changed

- The new **禁止自动调用子智能体** switch requires a direct request in the current turn before the plugin allows delegation. It covers same-model workers, light execution, Boost, debugging fallbacks, independent review, teams and workflows.
- Ask for one subagent and the plugin permits a single attempt. A failure, plan approval or “continue” does not authorize another worker. Required tests remain in force and outstanding reviews stay pending.

#### How to update

In the v3 side panel, select **检查更新** and then **立即更新**. Open **账号档位与计划执行** to enable the switch. It is off by default and retains your other preferences. To migrate from v2 to the native runtime, follow [Quick Install](#quick-install). If a plugin manager handles your installation, update there.

#### English Summary

- Keep work in the main session until you explicitly request help.
- Turn the switch off to restore your previous routing preferences.

<details>
<summary>Technical Details & Verification</summary>

Both runtimes check scope and count before dispatch. In Windows x64 tests, one explicit request for a single worker allowed exactly one of three concurrent calls. Nested calls and automatic retries were blocked.

</details>

### v3.0.0

#### What's changed

- Five hooks launch directly through a single Go executable. The same program handles the existing side panel, CLI and optional MCP. The plugin adds no background hook service.
- Delegation and model restrictions survive lock contention and delayed replies. Revision requests still require approval. A stale or partial test receipt cannot clear a later failure.

#### How to update

Back up active sessions and settings. Use the [pinned installer](#quick-install) to switch from v2 to Go, then restart Antigravity. A v2 panel update keeps the portable Node.js runtime. Silent updates stay within the installed major version.

#### English Summary

- Native ZIPs support Windows, macOS and Linux on x64 and ARM64.
- The portable ZIP and the six platform ZIPs have independent signed records. See [release assets](https://github.com/zou172866/Antigravity-agy-cmd/releases/tag/v3.0.0).

<details>
<summary>Technical Details & Verification</summary>

Process, race and rollback tests ran on Windows x64 and Linux x64 under WSL. macOS and ARM64 builds were cross-compiled and inspected. Native runs on those platforms remain unverified. See [rollout and rollback](https://github.com/zou172866/Antigravity-agy-cmd/blob/v4.1.0/docs/go-runtime/rollout.md). Include the OS, install method and a redacted reproducer in [bug reports](https://github.com/zou172866/Antigravity-agy-cmd/issues).

</details>

### v2.18.4

#### What's changed

- Enforce "no subagents" as a session-sticky hard block before tool execution across subagent spawning, messaging, swarm, workflow, and board dispatch calls; the ban persists across context compaction and long-chat transcript rollover until the user explicitly lifts it.
- Distinguish quoted rule examples or questions from real bans, allow single-turn leading `/boost` or `/swarm` commands for their matching scope without permanently lifting the ban, keep safe shutdown and status actions allowed, and restore independent review cleanly when lifted.
- Hard-block downgraded light-executor subagents and follow-up dispatches to prior light workers (including newly created or batch-launched workers) when "Strong Planning · Light Execution" is set to Off, while preserving existing audit facts, blind review gates, and normal same-model checks.
- Ensure state persistence or session-lock errors never downgrade a computed deny to allow, and keep hook-denied review checks pending human review instead of misclassifying them as unavailable or passed.
- Clarify in the side panel that setting Light Execution to Off only disables light-model delegation, while session-wide subagent bans are controlled directly in chat.

#### How to update

Users with silent auto-update enabled can wait for the background update. Otherwise open the **agy-cmd Auto-Router** side panel, click **Check Updates**, and then **Update Now**. Existing settings are preserved.

#### English Summary

- Enforce "no subagents" as a session-sticky PreToolUse hard deny across subagent, messaging, swarm, workflow, and board dispatch tools, persisting across `/compact` and transcript tail rollover until explicitly lifted.
- Distinguish rule discussions from real bans, allow single-turn leading slash commands without lifting the ban, and restore independent review gates cleanly once the ban is lifted.
- Hard-block downgraded light-executor delegation and follow-up dispatches to existing light workers when "Strong Planning · Light Execution" is set to Off while preserving audit facts, blind review, and normal same-model checks, backed by 304 passing tests.

### v2.18.3

#### What's changed

- Valid pre-test setup statements (such as setting environment variables or activating a virtual environment before running tests) now clear prior test failures cleanly instead of looping in auto-retry, while unsafe directory changes and trailing command or pipe masking remain blocked.
- Accurately parse wrapped desktop subagent launch receipts so partial batch failures are not misreported as launched, sibling roles keep isolated session IDs, and natural-language plan approvals preserve original task scope for follow-up worker reuse.
- Enforce "no subagents" constraints immediately on the active turn and across retries while ignoring quoted rules inside fenced code blocks during stop evaluation.
- Detect `# TODO` comments in Shell and PowerShell scripts without false positives on string literals, and preserve the original OS error code and failing relative path during rollback double-fault recovery.
- Eliminate exponential regex backtracking in package-manager directory flag parsing and harden cross-platform CLI path quoting and notice hashing.

#### How to update

Users with silent auto-update enabled can wait for the background update. Otherwise open the **agy-cmd Auto-Router** side panel, click **Check Updates**, and then **Update Now**. Existing settings are preserved.

#### English Summary

- Fix valid pre-verify setup clearing, wrapped desktop subagent receipt parsing, and natural-language plan approval handoff context.
- Tighten delegation-prohibited enforcement while ignoring fenced code blocks, and fix script comment auditing plus rollback double-fault diagnostics.
- Eliminate regex backtracking and harden CLI quoting/hashing with 299 passing tests.

### v2.18.2

#### What's changed

- Keep small shared-constant edits, tightly coupled or shared-context tasks, and requests that forbid delegation or lock/forbid model downgrade in the main session while preserving required independent review.
- Allow safe pre-test environment/directory cleanup, fail-fast trailing banners, and single-target semicolon/pipe test runs to clear cleanly once rerun directly.
- Isolate failure streaks, edit-fail oscillations, and verified-pass status per user turn, exempt first-red TDD test edits, and ignore non-source `.md` / state `.json` writes.
- Exempt pure `/compact` and non-code copywriting tasks from zero-edit false-completion blocks while keeping real code edits and approved plans guarded.
- Avoid false debug escalation or unattended-goal triggers from book-quoted titles, UI/resilience terms, and negated or read-only unattended safety rules.

#### How to update

Users with silent auto-update enabled can wait for the background update. Otherwise open the **agy-cmd Auto-Router** side panel, click **Check Updates**, and then **Update Now**. Existing settings are preserved.

#### English Summary

- Tighten delegation/model-lock constraints while preserving independent blind review.
- Eliminate 6 classes of real-session false triggers across pre-test cleanup, cross-turn failure leaks, TDD/non-source oscillations, zero-edit checks, and intent matching.
- Verify both source Mode B and installed pinned Mode A hook manifests with 291 passing tests.

### v2.18.1

#### 本次更新了什么

- 「全自动一条龙」优先让主会话处理小改动。仅凭上下文长或提到了多个文件，不再自动建议派工。
- 长消息中间的只读和拒绝委派要求也会参与判断。禁止修改的文件不再增加派工和自动冷审的工作量估计。
- 调整轻执行徽标的显示提示，要求确认助手启动或复用消息送达后再显示。

#### 怎么更新

已开启「自动静默更新」的 v2 用户可等待后台更新。其他用户请在右侧 agy-cmd 自动路由面板点击「检查更新」，再点「立即更新」。原设置会保留。

#### English Summary

- Small tasks stay in the main session even when context is long or multiple files are mentioned.
- Routing respects constraints throughout long requests and excludes prohibited work.
- The assistant is instructed to show the badge only after a confirmed handoff.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

与 v2.18.0 对照回放 118 组模拟请求。73 组小任务及对照输入中，派工建议从 47 次降至 0 次。27 组明确开发或已获批的任务均保留派工建议。回放统计的是路由建议，实际耗时和额度随任务而变化。

</details>

### v2.18.0

#### What's changed

- Follow-up edits and verification can return to the same Flash worker. Unrelated tasks get a fresh worker. Session reuse does not guarantee a cache hit.
- If the original worker is unavailable or delivery is rejected, the main session tries one replacement. If delivery is uncertain, it waits to avoid concurrent edits.
- Choose same-model Low execution to delegate within the current model family. The main session takes over when no matching Low option is available.
- Asking for skipped-test counts or prohibiting test skips keeps verification active.

#### How to update

Select **Check Update** and **Update Now** in the side panel. Your settings are preserved. Flash reuse needs no additional configuration.

#### English Summary

- Follow-up edits and rechecks prefer the original Flash worker. Uncertain delivery waits to avoid duplicate work.
- If the worker is unavailable, the main session tries one replacement and takes over if that fails.
- The optional same-model Low setting and improved test-skip detection are included in this release.

<details>
<summary>Technical Details & Verification</summary>

Regression tests cover automatic and approved-plan dispatch, multiline desktop messages, task changes, rejected delivery and independent reviews. A delivery acknowledgement alone cannot establish that a reused worker completed the task.

</details>

### v2.17.1

#### What's changed

- The Stop hook now uses test results when a prompt lists skipping tests among prohibited actions.
- Requests to report pass, fail and skip counts keep checks for removed assertions and disabled tests active. Explicit requests to skip verification for a turn still work.

#### How to update

Once published, select **Check Update** and **Update Now** in the side panel. Your settings are preserved.

#### English Summary

- Test prohibitions retain their meaning in lists and across line breaks.
- Long prompts retain their full context when the plugin checks permission to weaken tests.

<details>
<summary>Technical Details & Verification</summary>

Isolated replays of both the Flash and same_low requests covered successful and failed verification with fresh input and saved turn signals.

</details>

### v2.17.0

#### What's changed

- Choose `same_low` to delegate implementation to the Low tier of the current model family, including Gemini Helium. The default stays `flash`.
- If a matching Low model is unavailable or a launch fails, the plugin asks the main session to explain why and continue the work. A failed launch no longer counts as successful delegation.
- A request to implement a feature while leaving plugin settings untouched now keeps execution and verification active. Read-only and approval requirements still apply.

#### How to update

Once the release is available, select **Check Update** and **Update Now** in the side panel. Your settings are preserved. Select `same_low` under light execution to opt in.

#### English Summary

- The panel, CLI and MCP now support same-family Low execution.
- Scoped edit restrictions and failed launches no longer cause incorrect verification exemptions.

<details>
<summary>Technical Details & Verification</summary>

In the desktop app, Neon High delegated to Neon Low and reran all 21 ledger tests successfully. Isolated hook replays covered unsupported models and rejected launches.

</details>

### v2.16.6

- **Fewer false denials on PowerShell multi-check scripts**: Multi-step Windows PowerShell verification scripts that print section banners (`Write-Output` / `Write-Host`), save each check's exit code (`$rc1 = $LASTEXITCODE`, `$rc2 = $LASTEXITCODE`, …), and fail non-zero if any captured check failed (`if ($rc1 -ne 0 -or $rc2 -ne 0) { exit 1 }`) now run cleanly without tripping the fake-green guard. Truly exit-masking patterns—such as unguarded `; Write-Output`, omitted exit variables, `-and` instead of `-or`, or wrapping tests inside `Write-Output (npm test)` / `echo (npm test)`—remain strictly blocked.
- **Multi-repo absolute test paths now clear cleanly after full-suite passes**: When a targeted test run from a multi-repo workspace root passes explicit paths inside a single subproject (such as `node --test repo/tests/...`), `agy-cmd` now attributes that failure to the subproject itself—so a subsequent full-suite pass (`npm --prefix repo test`) clears the failure without spurious Stop-hook retries, while cross-repo test runs stay strictly isolated and hook-denied commands never leave ghost failures.
- **No more false red-phase lock popups on brand-new test code or mid-block assertion additions**: Debugging newly created test files or newly added test blocks that have never passed yet—as well as updating a plain comment and inserting pure assertions inside preserved test code—no longer triggers redundant red-phase confirmation popups. Test-weakening protection (dropped assertions, `.skip`, semantic downgrades) stays fully enforced, and newly added tests automatically graduate into the red-phase lock as soon as they pass once.

### v2.16.5

- **Model-tier & token-cost guidance on high-cost review switches**: The right-hand panel and CLI reference now annotate **Pre-Code Plan Cold Review**, **Strict Delivery Mode**, and **Auto-Boost After Plan Approval** so you know when extra reviews pay off (mid/lower-tier models or high-risk changes) versus when they add roughly 20%–55% extra token spend on flagship high-thinking models.
- **Anti-redundant-recheck guard on stuck escalations**: When automatic Boost or Free-Tier read-only troubleshooting hands work to a specialist subagent, the main session is now instructed to trust read-only findings backed by `file:line` evidence and verify only key edit points instead of re-investigating from scratch.
- **Upgraded `/goal` & Best-of-N playbooks**: Refactored the long-horizon `/goal` template from a rigid 9-step serial script into Boris's three essentials (goal/scope, thinking & stop budget, deterministic verification + per-batch commits) so strong models plan intermediate steps autonomously, and added a 4-prompt **Deep Breakthrough Amplifiers** guide paired with deterministic test/benchmark gates.

### v2.16.4

- **Precision fix for `test_weakening_guard` conditional skips**: Separates runtime environment/dependency skips (`@pytest.mark.skipif(not HAS_FFMPEG, ...)`, `@unittest.skipUnless(...)`, `if ...: pytest.skip(...)`, `except ImportError/FileNotFoundError: pytest.skip(...)`, JS `it.skipIf(!HAS_DOCKER)`, Go `if testing.Short() { t.Skip(...) }`) from unconditional or constant-truthy skips (`@pytest.mark.skip`, `skipif(True)`, `skipif(not (False))`, unguarded `pytest.skip()`, `except Exception: pytest.skip()`), and scopes Go `t.Skip` matching so Python `t.skip()`/`b.skip()` is never falsely flagged.
- **No more false weakening popups on brand-new test files or unbaselined overwrites**: Newly created test files containing real assertions alongside conditional env guards or teardown cleanup (`except OSError: pass`, `catch {}`, helper `return;`) now pass cleanly, while unconditional skips, tautologies, dead branches, and 0-assertion empty test files remain strictly blocked (`force_ask`). Out-of-workspace, oversized (>512 KB), and PostToolUse `Overwrite: true` writes no longer diff against an empty baseline to fabricate phantom skip additions.
- **Clearer `force_ask` diagnostics & retained anti-smuggling guards**: Confirmation prompts now distinguish new-file checks from existing-test weakening and show the matched skip markers (e.g., `（命中：@pytest.mark.skip ×3）`). Wrapping existing tests with conditional skips, smuggling skips alongside dummy new tests, and adding conditional skips during active red-phase failures remain blocked.

### v2.16.3

- **Fixed Windows PowerShell `Push-Location` / `Pop-Location` false-positives**: Commands that preserve real exit codes using `$code=$LASTEXITCODE; Pop-Location; exit $code`, `if ($LASTEXITCODE -ne 0) { Pop-Location; exit $code }`, or exit-preserving `try { ... } finally { Pop-Location }` are no longer misclassified as fake-green—passing reruns now clear earlier failures and stop needless Stop-hook retries or premature stuck escalations. Truly exit-masking forms (such as bare `; Pop-Location`, unguarded `try/finally`, or `exit 0`) remain blocked.
- **Wrong-directory invocation errors no longer stick forever**: When a test command fails immediately in the wrong directory because the target file or manifest does not exist (zero tests ran), re-running the same test or full suite in the right subdirectory now clears the stale record while preserving strict cross-repo isolation for real test failures.
- **Respects user tool-permission denials**: Clicking **Deny** on a confirmation dialog (such as asking the assistant what happened) lets the assistant answer and wait for confirmation instead of being bounced back by the Stop auto-retry hook.

### v2.16.2

- **Far fewer false Stop retries and fake-green denials**: Properly recognizes passing receipts from background tasks and truncated long outputs, supports Windows PowerShell 5.1 strict fail-fast chains, `Set-Location`/`pushd`, and read-only inspection pipelines; benign scripts using `Test-Path` are no longer blocked, and passing composite scripts (`npm run verify`) or `run_checks` reruns accurately clear prior failures.
- **Fewer premature auto-Boost / research escalations**: Newly applied edits are allowed to run verification before escalating, parallel failures in the same turn deduplicate cleanly, and graduating from compile errors to runtime assertions resets oscillation count.
- **Smarter red-phase test guard with change fingerprints**: Strictly additive regression assertions/tests (passing 6 anti-bypass invariants with zero deletions/modifications) are allowed during red phase; real modifications still prompt with a readable `+N/-M` line & assertion fingerprint and stay scoped to the failing subrepo.

### v2.16.1

- **No more missed files when batch-editing >16 files**: Delivery audits now record every single file written by large `apply_edits` batches instead of capping at 16; on partial failures, only files confirmed in the receipt count as modified.

### v2.16.0

- **New default-ON Anti-Shortcut Integrity Guard (0 extra quota)**: Automatically blocks fake-green test masking (`|| true`, `; exit 0`, etc.), quiet test/config tampering, newly inserted `NotImplementedError` stubs, and direct-fix turns claiming completion without modifying anything.
- **New opt-in Strict Delivery Mode**: One switch in the panel or CLI combines the delivery test gate with bounded independent `research` blind review on multi-file or multi-item edits (injecting host-verified intent, edited files, and test summaries, and invalidating stale passes if code changes afterward).

<details>
<summary>Technical details</summary>

- Added `integrityGuardEnabled` (`--integrity-guard`) and `strictDeliveryMode` (`--strict-delivery`) across hooks, Sidecar panel, and CLI; hardened scoped verification ledgers across package dirs, test families, and filtered subsets, with `/compact` continuity and zero raw user prompt persistence in `.state.json`.
- Hardened optional standalone MCP server TDQS `outputSchema` / `structuredContent` contracts and added GitHub Actions CI, CodeQL, and cross-platform path fixes.

</details>

### v2.15.5

- **Eliminated Windows console-window flashes when switching chats (#3)**: Switching tabs or refreshing conversation metadata on Windows no longer flashes `conhost.exe` black windows and avoids Sidecar UI stalls.
- **Optional standalone MCP stdio server & container packaging**: Available for external MCP clients and registries while keeping **0 background MCP processes** and **0 always-on prefix tokens** inside Antigravity Desktop.

---

## Companion Plugin: Pair with `agy-dart`

While `agy-cmd` enforces **task routing, delivery test gates, approval guardrails, and stuck recovery**, its zero-dependency companion plugin [**`agy-dart`**](https://github.com/zou172866/Antigravity-agy-dart) handles **tool-call batching, noisy CLI log trimming, KV-cache hit optimization, and 5-hour background quota-burn protection**. Install both for the complete Antigravity setup.

---

## Sponsors & Support

### Corporate Sponsors (Slots Open)

`agy-cmd` and `agy-dart` reach active **Google Antigravity, Claude Code, and Codex** power users and engineering leads. Monthly logo & link placements are available across both repositories:

| 🥇 Premier Partner (Open) | 🥈 Gold Sponsor (Open) | 🥈 Gold Sponsor (Open) |
| :---: | :---: | :---: |
| **[Place Your Brand Logo & Link Here](mailto:mr.prj@qq.com?subject=agy-cmd%20Sponsor)**<br/><sub>Reach heavy AI coding developers</sub> | **[Slot Available · Inquire](mailto:mr.prj@qq.com?subject=agy-cmd%20Sponsor)**<br/><sub>Featured in EN & ZH READMEs</sub> | **[Slot Available · Inquire](mailto:mr.prj@qq.com?subject=agy-cmd%20Sponsor)**<br/><sub>Direct visibility to Agent builders</sub> |

> Sponsorship inquiries: [`mr.prj@qq.com`](mailto:mr.prj@qq.com) or WeChat `zhijianzhizou` (note `Sponsor`).

### Individual Support

`agy-cmd` is independently maintained to keep pace with frequent Antigravity Desktop releases. If it saved you from broken edits or burned quota, feel free to buy the author a coffee:

<details>
<summary><strong>☕ Tip via WeChat Pay (QR Code)</strong></summary>
<br/>
<p align="left">
  <img src=".github/assets/wechat-tip.png" width="220" alt="WeChat Pay Tip QR Code" />
</p>
</details>

---

## Community & Custom Workflows

- **Developer Community (QQ Group & WeChat)**:
  - **QQ Group**: **`1131633447`** (direct join for multi-agent routing & quota optimization discussions);
  - **WeChat Group**: Add WeChat **`zhijianzhizou`** (note `Antigravity` or `agy`) for multi-agent routing tips, quota optimization, and release updates.
- **Custom MCP / Skills & Team Consulting**: Available for commercial engagements:
  1. **Team AI Guardrails & Routing**: Custom approval gates, automated test verification hooks, and quota governance for Google Antigravity, Claude Code, and Codex;
  2. **Custom MCP Servers & Production Skills**: Private internal tool integrations, anti-hallucination knowledge pipelines, and automated delivery workflows;
  3. **Advisory & Team Workshops**: Practical onboarding for engineering and content teams adopting agentic workflows.
  - **Business Contact**: [`mr.prj@qq.com`](mailto:mr.prj@qq.com) ｜ WeChat **`zhijianzhizou`** (note `Business`).
