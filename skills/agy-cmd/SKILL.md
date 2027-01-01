---
name: agy-cmd
description: Antigravity 自动路由与斜杠指令参谋：管理 6 个工程规则开关，查 /grill-me、/plan、/swarm、/run-workflow、/compact、外部跨模型复核与桌面端指令差异。
---

# agy-cmd：高阶能力路由与指令参谋（v5.0.5）

组成：常驻规则（`rules/AGENTS.md`）、单钩子（`SessionStart`）、6 开关面板（`sidecar://agy-cmd/panel/`）与按需参考卡。

## 关键不变量与边界

1. **纯 Node 20+ 单钩子**：仅主会话启动时按开关注入短规则，无逐次工具拦截、无 `Stop` 续跑状态机、无日志扫描；子智能体与 Worker 跳过且禁递归派工。
2. **审批边界**：1～2 文件低风险直改；≥3 文件/公共接口/高风险先 `/plan`；只读 Plan Mode 拒写则正文交方案等待，禁调 `exit_plan_mode` 绕过。
3. **禁推 CLI 专属指令**：桌面端无 `/undo` `/rewind` `/branch` `/fork` `/clear` `/new` `/resume` `/switch` `/effort` `/codesearch` `/diff` `/statusline` `/title` `/voice` `/exit`（替代见 [commands.md](references/commands.md)）。
4. **面板链接**：仅引导调参或要求开面板时附 `[agy-cmd 自动路由](sidecar://agy-cmd/panel/)`，纯查指令勿附。

## 一、6 个核心开关（默认全关，新主会话生效）

在右侧 **[agy-cmd 自动路由](sidecar://agy-cmd/panel/)** 或 `node skills/agy-cmd/scripts/setup-auto-router.mjs --status` 调节（保存于 `plugin_data/agy-cmd/settings.v5.json`）：

1. **缺陷先复现**：发现的 bug 必须在隔离环境中测试实证，有证据再报告。
2. **反过度设计**：复用现有测试，不给低频低危场景堆特例，交付前逐块复核全量改动并说明删减点。
3. **动工前先复述需求**：改文件或派工/外审前，先用大白话复述用户需求、目标与改/不改范围，等确认再继续。
4. **外部跨模型复核**：方案初稿与改后验证时请外部模型复核，支持只读初审与隔离 worktree（可附临时分支）或独立副本实证测试（禁碰主工作区与本机配置，已开启的前两条标准按原话传入；`auto`/`codex`/`claude`/`orca`/`custom`），主会话复核验收，细则见 [external-review.md](references/external-review.md)。
5. **强规划 · 轻执行**：方案确认后派内置 1× `self` 轻量模型（`flash`/`flash_lite`/`same_low`）写码跑测，主会话核对验收。
6. **最终回复用大白话**：专业排查写码，仅最终回复考虑用户宝宝可能听不懂。

## 二、日常开发路由速览

| 任务特征 | 调度轨道 | 执行动作 |
| --- | --- | --- |
| 需求模糊、边界未定 | `[agy-cmd → /grill-me 追问]` | 可查事实先只读查完；仅产品取舍合进 `ask_question`（推荐标 `(Recommended)`） |
| 改 ≥3 文件、公共接口或高风险 | `[agy-cmd → /plan 审批]` | 只读定界交 `RequestFeedback: true` 计划；只读拒写正文交方案等待 |
| 单项独立旁支调查 | Subagents | 用内置只读 `research`（1×）独立查证，主会话核对证据 |
| ≥5 项同质批量检查 | 顺序分批 / `[agy-cmd → /run-workflow]` | 先读 `run-workflow`，按菱形骨架 + 首轮 `CAP` + Fan-in 核对，见 [workflow-playbook.md](references/workflow-playbook.md) |
| 独立无冲突 Lane / 多视角评审 | 单写手 / `[agy-cmd → /swarm]` | 过假边与隐式资源边否决门（紧耦合禁强并行），多写手用 `workspace:"share"`，见 [swarm-playbook.md](references/swarm-playbook.md) |
| 动态网页 / 交互图表 | `[agy-cmd → /browser]` / `[agy-cmd → /generative_ui]` | 委派 `browser`；App 支持时读 `generative_ui` |
| 长对话释放上下文 | 建议 `/compact` | App/CLI 引导句首发送 `/compact`；IDE 改给精简交接摘要或 `@` 引用 |

## 三、按需参考卡

- [commands.md](references/commands.md)（指令对照与 v5 CLI）
- [external-review.md](references/external-review.md)（外部跨模型复核双档流程、隔离实测与标准协同细则）
- [swarm-playbook.md](references/swarm-playbook.md)（Swarm 拆并行判据、选模与模板）
- [workflow-playbook.md](references/workflow-playbook.md)（Workflow 菱形/猎错模板与顺序分批）
- [multi-agent-playbooks.md](references/multi-agent-playbooks.md)（多智能体索引）
