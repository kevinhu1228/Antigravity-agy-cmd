<div align="center">

**简体中文** · [English](README.md)

<img src="assets/logo.svg" alt="agy-cmd logo" width="80" />

# agy-cmd

**Google Antigravity 桌面端 / IDE 极简工程规则与路由插件（v5 · 纯 Node.js 20+）**

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)

[快速安装](#快速安装) · [6 个核心开关](#6-个核心开关) · [怎么更新](#怎么更新) · [命令行管理](#命令行管理)

</div>

---

## v5.0.0 极简重构亮点

- **纯 Node.js 20+ 单源**：移除 Go 双端构建与 6 平台原生包，统一发行单个通用包 `agy-cmd-node-v5.0.0.zip`。
- **仅 1 个 `SessionStart` 钩子**：零每步工具/轮次拦截，零会话状态机与日志尾扫，全关时零 Token 开销。
- **6 个清晰可控的工程开关**：全默认关闭，右侧边栏面板（`sidecar://agy-cmd/panel/`）一键开关，新主会话生效。
- **统一强制 Ed25519 + SHA-256 验签自更新**：支持手动点击更新与后台定时查新 / 同主版静默安装，失败自动回滚。

---

## 快速安装

需要本机已安装 **Node.js 20+**。安装后重启 Antigravity 生效。

```powershell
# Windows（PowerShell 一行直装）
irm https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v5.0.0/install.ps1 | iex
```

```bash
# macOS / Linux（一行直装）
curl -fsSL https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v5.0.0/install.sh | sh
```

- **离线稳定包（校验 SHA-256）**：从 [GitHub Releases](https://github.com/zou172866/Antigravity-agy-cmd/releases/latest) 下载 `agy-cmd-node-v5.0.0.zip` 与 `SHA256SUMS.txt`：
  - Windows：`.\install.ps1 --archive .\agy-cmd-node-v5.0.0.zip --checksums .\SHA256SUMS.txt`
  - macOS / Linux：`sh ./install.sh --archive ./agy-cmd-node-v5.0.0.zip --checksums ./SHA256SUMS.txt`
- **从旧版 v4 升级**：直接重新运行上述安装命令即可安全替换旧插件目录（自动保留原 `enabled` 状态，绝不覆盖旧 `settings.json`，首次读取时只读白名单继承 6 组对应开关）。

---

## 6 个核心开关

打开右侧边栏 **agy-cmd 自动路由** 面板（`sidecar://agy-cmd/panel/`），按需开启（保存于 `plugin_data/agy-cmd/settings.v5.json`）：

1. **缺陷先复现**：修运行时问题前先在授权内实测复现留证，证据不足先核查不瞎改。
2. **反过度设计**：优先复用现有测试，不给低频低危场景堆特例，交付前逐块复核全量 diff 并说明删减点。
3. **动工前先复述需求**：纯问答直答；正式改文件或发起派工/外审前先用大白话确认目标与改/不改范围。
4. **外部跨模型复核**：方案成稿前与改后验证完成时请异模型只读复核，支持 `auto` / `codex` / `claude` / `orca` 与 `custom` 自定义只读偏好，详见 [external-review.md](skills/agy-cmd/references/external-review.md)。
5. **强规划 · 轻执行**：方案确认后直接用内置 1× `self` 轻量模型（`flash` / `flash_lite` / `same_low`）写码跑测，主会话核对全量改动并验收。
6. **最终回复用大白话**：思考、排查、写码与验证保持完整专业深度，仅最终回复用通俗大白话讲清。

> **能力边界说明**：v5 移除了 `PreToolUse` / `PostToolUse` / `PreInvocation` / `Stop` 钩子及 `transcript.jsonl` 扫描，不再提供逐次工具硬拦截或自动续跑状态机；子智能体与 Worker 自动跳过。

---

## 怎么更新

- **面板一键更新**：打开右侧面板点击 **「检查更新」**，发现带有效 Ed25519 签名的新版本后点击 **「立即更新」**（支持切换自动 / 官方直连 / 国内镜像；可按需开启后台同主版本静默自动安装）。
- **终端覆盖升级**：重新运行上方 [快速安装](#快速安装) 命令即可。

---

## 命令行管理

```bash
# 查看插件状态与当前 settings.v5.json 配置
node skills/agy-cmd/scripts/setup-auto-router.mjs --status

# 开关工程规则（示例）
node skills/agy-cmd/scripts/setup-auto-router.mjs --repro-before-fix on --anti-bloat-guard on
node skills/agy-cmd/scripts/setup-auto-router.mjs --confirm-requirements on --plain-explain on
node skills/agy-cmd/scripts/setup-auto-router.mjs --external-review on --external-reviewer codex --external-review-effort codex_63_ultra
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor on --light-executor-model flash

# 停用插件（不删除用户配置文件）
node skills/agy-cmd/scripts/setup-auto-router.mjs --remove
```

完整指令对照见 [commands.md](skills/agy-cmd/references/commands.md)，开发与验证说明见 [DEV_GUIDE.md](https://github.com/zou172866/Antigravity-agy-cmd/blob/main/docs/DEV_GUIDE.md)。
