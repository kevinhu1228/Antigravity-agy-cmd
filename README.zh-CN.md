<div align="center">

**简体中文** · [English](README.md)

<img src="assets/logo.svg" alt="agy-cmd logo" width="80" />

# agy-cmd

**Google Antigravity 桌面端 / IDE 极简工程规则与路由插件（v5 · 纯 Node.js 20+）**

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE) [![Glama MCP](https://glama.ai/mcp/servers/zou172866/Antigravity-agy-cmd/badges/score.svg)](https://glama.ai/mcp/servers/zou172866/Antigravity-agy-cmd) <sub>旧版 MCP 服务</sub>

[快速安装](#快速安装) · [7 个核心开关](#7-个核心开关) · [怎么更新](#怎么更新) · [命令行管理](#命令行管理)

</div>

---

## v5.0.0 极简重构亮点

- **纯 Node.js 20+ 单源**：移除 Go 双端构建与 6 平台原生包，统一发行单个通用包 `agy-cmd-node-v5.0.6.zip`。
- **仅 1 个 `SessionStart` 钩子**：零每步工具/轮次拦截，零会话状态机与日志尾扫，全关时零 Token 开销。
- **7 个清晰可控的工程开关**：全默认关闭，右侧边栏面板（`sidecar://agy-cmd/panel/`）一键开关，新主会话生效。
- **统一强制 Ed25519 + SHA-256 验签自更新**：支持手动点击更新与后台定时查新 / 同主版静默安装，失败自动回滚。

---

## 快速安装

需要本机已安装 **Node.js 20+**。安装后重启 Antigravity 生效。

```powershell
# Windows（PowerShell 一行直装）
irm https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v5.0.6/install.ps1 | iex
```

```bash
# macOS / Linux（一行直装）
curl -fsSL https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v5.0.6/install.sh | sh
```

- **离线稳定包（校验 SHA-256）**：从 [GitHub Releases](https://github.com/zou172866/Antigravity-agy-cmd/releases/latest) 下载 `agy-cmd-node-v5.0.6.zip` 与 `SHA256SUMS.txt`：
  - Windows：`.\install.ps1 --archive .\agy-cmd-node-v5.0.6.zip --checksums .\SHA256SUMS.txt`
  - macOS / Linux：`sh ./install.sh --archive ./agy-cmd-node-v5.0.6.zip --checksums ./SHA256SUMS.txt`
- **从 v4.1.0 升级** 请先确认 Antigravity 能找到 Node.js 20 或更高版本。在原面板点击 **检查更新 → 立即更新**，重启 Antigravity 后再打开面板，插件会自动完成切换并保留本地规则和已有设置。若还看到缺少 SHA-256 的旧提示，先点 **重新检查**。GitHub 限流时请稍后再试。

---

## 7 个核心开关

右侧边栏 **agy-cmd 自动路由** 面板（`sidecar://agy-cmd/panel/`）用通俗大白话展示开关说明，并在底部折叠栏实时同步发给 AI 的规则原文。设置保存在 `plugin_data/agy-cmd/settings.v5.json`。

1. **缺陷先复现**：发现的 bug 必须在隔离环境中测试实证，有证据再报告。
2. **反过度设计**：优先复用现有测试，不给低频低危场景堆特例，交付前逐块复核全量 diff 并说明删减点。
3. **动工前先复述需求**：可先只读查看代码；改文件、派工或发起外审前先复述目标和范围，等用户确认再继续。
4. **开发自动建工作树**：正式改代码前用纯 Git `git worktree` 建隔离工作树开发跑测，不动主工作区；验收汇报并经用户确认后再合并回主分支并清理。
5. **外部跨模型协作与复核**：支持方案只读初审、修前隔离复现与改后隔离终审，并仅在用户确认包含外部协作写码/排查的方案后，经 Orca 优先调 Codex 在隔离工作树协作（面板提供 `codex` / `auto` / `orca` / `custom` 四个通道，兼容旧 `claude` 配置），详见[外部协作与工作树细则](skills/agy-cmd/references/external-review.md)。
6. **强规划 · 轻执行**：方案确认后直接用内置 1× `self` 轻量模型（`flash` / `flash_lite` / `same_low`）写码跑测，主会话核对全量改动并验收。
7. **大白话回复**：思考、排查、写码与验证保持完整专业深度，仅最终回复用通俗大白话讲清。

> **能力边界说明**：v5 移除了 `PreToolUse` / `PostToolUse` / `PreInvocation` / `Stop` 钩子及 `transcript.jsonl` 扫描，不再提供逐次工具硬拦截或自动续跑状态机；子智能体与 Worker 自动跳过。

---

## 怎么更新

从 v5.0.4 起，面板会自动使用 5.x 专属更新通道。已安装 v5.0.0 至 v5.0.3 的用户可以直接从原面板升级，更新来源和自动安装设置都会保留。

- **面板一键更新**：打开右侧面板点击 **「检查更新」**，发现带有效 Ed25519 签名的新版本后点击 **「立即更新」**（支持切换自动 / 官方直连 / 国内镜像；可按需开启后台同主版本静默自动安装）。
- **终端覆盖升级**：重新运行上方 [快速安装](#快速安装) 命令即可。

---

## 命令行管理

```bash
# 查看插件状态与当前 settings.v5.json 配置
node skills/agy-cmd/scripts/setup-auto-router.mjs --status

# 开关工程规则（示例）
node skills/agy-cmd/scripts/setup-auto-router.mjs --repro-before-fix on --anti-bloat-guard on
node skills/agy-cmd/scripts/setup-auto-router.mjs --confirm-requirements on --dev-worktree on --plain-explain on
node skills/agy-cmd/scripts/setup-auto-router.mjs --external-review on --external-reviewer codex --external-review-effort codex_63_ultra
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor on --light-executor-model flash

# 停用插件（不删除用户配置文件）
node skills/agy-cmd/scripts/setup-auto-router.mjs --remove
```

完整指令对照见 [commands.md](skills/agy-cmd/references/commands.md)，开发与验证说明见 [DEV_GUIDE.md](https://github.com/zou172866/Antigravity-agy-cmd/blob/main/docs/DEV_GUIDE.md)。
