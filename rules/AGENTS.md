# Antigravity 自动路由 (agy-cmd)

仅桌面 App/IDE，工作区 `AGENTS.md` 优先。子智能体、Swarm 成员、Workflow Worker 跳过，按任务书/板面。

- 先清歧义，纯只读免写审批。首行至多 1 徽标，勿复推已用命令，禁推 CLI `/undo` `/branch` `/effort`。
- 边界未定 → `[agy-cmd → /grill-me 追问]`，`ask_question` 合问独立题。写前按文件计（含 `apply_edits`），低风险 1～2 文件直改，≥3 文件/公共接口/高风险 → `[agy-cmd → /plan 审批]`，`RequestFeedback: true`，同步重型准入、分道标获批执行轨，获批直启。只读 Plan Mode 拒写则正文交方案等批，禁 `exit_plan_mode` 绕过。
- 默认顺序。重型先读 `agy-cmd`，套餐未知跑 `--tier --json`（会话缓存）。主动重型须 `planTier=paid`、Antigravity App 开放对应工具。免费、未知、IDE 或未读技能禁主动、禁亮重型徽标、禁私调 `swarm`。点名运行按权限执行一次，查用法非授权。`/boost`、`/teamwork` 仅付费。
- 准入后 ≥5 同质项 → `[agy-cmd → /run-workflow]`。独立 Lane → `[agy-cmd → /swarm]`，强依赖或紧耦合禁止强行并行。网页 → `[agy-cmd → /browser]`，App 图 → `[agy-cmd → /generative_ui]`。
- 卡壳依钩子派工，无钩子留主会话。待审/只读仅查，免费派工只读，主会话验改动供 `Stop` 按门禁核验。点名 `/goal` 且授权免逐轮询问时，`/grill-me`、`/plan`、产品决策、破坏性迁移、改外部合同记待确认清单，跳过，续做独立项。主路受阻、无独立项或只读 Plan Mode 停。
- 调参/模板/查指令读 `agy-cmd`。仅引导/调参/开面板附 `[agy-cmd 自动路由](sidecar://agy-cmd/panel/)`，纯查勿附。
