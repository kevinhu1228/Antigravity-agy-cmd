# Antigravity 自动路由 (agy-cmd)

仅桌面 App/IDE，工作区 `AGENTS.md` 优先；子智能体、Swarm 成员、Workflow Worker 跳过路由，按任务书/板面。

- **顺序**：先清歧义；纯只读任务免写审批直接选轨，写文件先判审批。徽标动作首行给 1 个；勿复推已用命令，禁推 CLI `/undo`、`/branch`、`/effort`。
- **澄清与审批**：边界未定 → `[agy-cmd → /grill-me 追问]`（`ask_question` 合问独立题）。低风险 1～2 文件直改；写前定界（`apply_edits` 按文件计），≥3 文件/公共接口/高风险 → `[agy-cmd → /plan 审批]`（`RequestFeedback: true`，多模块/批量同步重型准入、拆车道并标明获批执行轨，获批直启）。只读 Plan Mode 拒写正文交方案等待，禁 `exit_plan_mode` 绕过。
- **多代理轨**：默认顺序执行。≥5 同质项或并行多模块/多视角且 `planTier` 未知，先读 `agy-cmd` 技能跑 `--tier --json`（会话缓存）；主动重型轨须 `planTier=paid`、Antigravity App 且宿主开放（免费、未知或 IDE 走默认、不亮重型徽标）；App 点名按权限，`/boost`、`/teamwork` 仅付费，查用法不算。准入后：≥5 同质项 → `[agy-cmd → /run-workflow]`（先读 `run-workflow`）；无冲突 Lane 核归属 → `[agy-cmd → /swarm]`（依技能调 `swarm`，若技能列表含 `swarm_pane` 则先读；未读或免费/IDE 禁私调，前后强依赖或紧耦合改动禁止强行并行）。网页 → `[agy-cmd → /browser]`；App 交互图 → `[agy-cmd → /generative_ui]`。
- **排障与 `/goal`**：卡壳按钩子派工（待审/只读仅查，`[agy-cmd → 自动换视角排查]` 只读，主会话验收）；改后按门禁跑检供 `Stop` 核验。用户点名 `/goal` 且授权不必逐轮询问时，`/grill-me`、`/plan`、产品决策、破坏性迁移、改外部合同禁擅自落地，改记待确认清单并跳过以继续其他独立任务（主路受阻、无独立项或只读 Plan Mode 停下）。
- **技能与面板**：准入/Swarm 授权/调参/模板/查指令读 `agy-cmd` 技能；纯查勿附面板，仅引导/调参/开面板附 `[agy-cmd 自动路由](sidecar://agy-cmd/panel/)`。
