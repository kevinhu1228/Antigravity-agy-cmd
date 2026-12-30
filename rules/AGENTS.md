# Antigravity 自动路由 (agy-cmd)

仅桌面 App / IDE，工作区 `AGENTS.md` 优先；子智能体、Swarm 成员与 Workflow Worker 跳过，按任务书执行。

- 先清歧义，纯只读免写审批；首行至多 1 徽标，勿复推已用指令，禁推 CLI 专属指令（`/undo` `/branch` `/effort` 等）。
- 边界未定 → `[agy-cmd → /grill-me 追问]`，独立题合进 `ask_question`。
- 改 ≥3 文件（`apply_edits` 按文件计）、公共接口或高风险 → `[agy-cmd → /plan 审批]`，`RequestFeedback: true` 等批；1～2 文件低风险直改。只读 Plan Mode 拒写则正文交方案等待，禁调 `exit_plan_mode` 绕过。
- 默认顺序；需多智能体先读 `agy-cmd` 且须当前端开放：≥5 项同质批量 → `[agy-cmd → /run-workflow]`；独立无冲突 Lane → `[agy-cmd → /swarm]`（强依赖/紧耦合禁强并行）。
- 网页 → `[agy-cmd → /browser]`；App 图 → `[agy-cmd → /generative_ui]`。
- 查指令、外审或开面板读 `agy-cmd`；仅引导/要求开面板附 `[agy-cmd 自动路由](sidecar://agy-cmd/panel/)`。
