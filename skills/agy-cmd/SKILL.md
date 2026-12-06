---
name: agy-cmd
description: Antigravity 自动路由与斜杠指令参谋：调自动重试/门禁/Boost，查 /grill-me、/plan、/goal、/boost、/swarm、/run-workflow、/compact（禁混 CLI 命令）。
---

# agy-cmd：高阶能力自动路由与指令参谋（v2.14.10）

组成：常驻精简规则（`rules/AGENTS.md`）、零稳态开销钩子（`hooks.json`）、右侧 Sidecar 面板（`sidecar://agy-cmd/panel/`）与按需指令参谋。

## 关键不变量

1. **免费安全默认**：`planTier="free"`、`boostEnabled=false`。`/boost`、`/teamwork` 仅付费；`/swarm`、`/run-workflow` 全套餐开放但耗额高，免费默认不主动推荐。卡壳改派内置只读 `research`（1× 原价，避开自定义 Agent 4× 配额倍率），不可用则留主会话。
2. **首次引导**：初始化或未确认时，提醒打开 **[agy-cmd 自动路由](sidecar://agy-cmd/panel/)** 确认 **① 自动重试次数** 与 **② 会员 Boost 自动接入**。
3. **审批与轻量边界**：只读 Plan Mode 拒写时正文交方案等待，严禁 `exit_plan_mode` 绕过；1～2 文件明确低风险直改，不亮徽标、不建计划、不推指令。
4. **严禁 CLI 专属指令**：禁推 `/undo`、`/rewind`、`/branch`、`/fork`、`/clear`、`/new`、`/resume`、`/switch`、`/effort`、`/codesearch`、`/diff`、`/statusline`、`/title`、`/voice`、`/exit`。

## 工作流程

### 模式 A：面板调参、门禁与自检

App（含 SSH 转发）在 **[agy-cmd 自动路由](sidecar://agy-cmd/panel/)** 调节；IDE/CLI 或聊天口令调 [scripts/setup_auto_router.py](scripts/setup_auto_router.py)（其他目录传绝对路径，Linux/macOS 用 `python3`，Windows 可用 `python`）：

```bash
# 自动重试（off / 1..50 / infinite）与范围（smart 默认 / all_failures / goal_only）
python3 scripts/setup_auto_router.py --auto-retry 5
python3 scripts/setup_auto_router.py --retry-scope smart

# 套餐、Boost、降级保护与统计清零（on/off；默认 free）
python3 scripts/setup_auto_router.py --plan-tier free
python3 scripts/setup_auto_router.py --plan-tier paid --boost on --boost-after-plan-approval off
python3 scripts/setup_auto_router.py --free-fallback on --plan-fallback on
python3 scripts/setup_auto_router.py --reset-stats

# 交付测试门禁（默认关；"" 清空自定义命令回退自动探测；单轮「这次跳过测试」豁免）
python3 scripts/setup_auto_router.py --delivery-test-gate on
python3 scripts/setup_auto_router.py --delivery-test-cmd "npm run typecheck && npm test"

# 写前计划冷审 / 完工独立盲审（默认关；各最多 1 轮内置只读 1x research，强制全局查引用方；盲审 Stop 核验真实调起）
python3 scripts/setup_auto_router.py --pre-plan-review on
python3 scripts/setup_auto_router.py --free-plan-review on

# 强规划·轻执行（off / plan_approved / auto）与档位（内置 self 1x：flash / flash_lite；6 维成本门控 + OWNS/DONE_WHEN + 2 次熔断）
python3 scripts/setup_auto_router.py --light-executor auto --light-executor-model flash

# 自更新与下载源（auto / official / cn；静态清单强制 Ed25519 + SHA-256 校验）
python3 scripts/setup_auto_router.py --auto-update-check on --auto-update-install off
python3 scripts/setup_auto_router.py --update-source auto

# 查档 / 状态 / 安装 / 零漂移校验 / 停用
python3 scripts/setup_auto_router.py --tier --json
python3 scripts/setup_auto_router.py --status
python3 scripts/setup_auto_router.py --install
python3 scripts/setup_auto_router.py --sync-check
python3 scripts/setup_auto_router.py --remove
```

> **面板链接边界**：仅安装引导、调参或要求开面板时附 `[agy-cmd 自动路由](sidecar://agy-cmd/panel/)`（App `v2.35.1+` 自动弹开）；**纯查指令对比勿附**。

### 模式 B：日常开发自动调度

**重型路由准入三步（读/写分轨 + 审批并轨）**：
1. **读/写分轨**：纯只读多代理任务免写审批直进准入；写 ≥3 文件的多模块/批量任务在 `/plan` 方案内同步完成准入与车道拆分并标明 `获批执行轨：[agy-cmd → /swarm]` 或 `[agy-cmd → /run-workflow]`，获批直启。点名运行按单次执行（查用法不算），原生命令直接跟随。
2. **宿主检查**：须 Antigravity App 且公开工具含目标能力（`run_workflow`/`swarm`）；IDE、未知宿主或未开放留主会话（勿以磁盘存在技能作证）。
3. **查档缓存**：会话内 `planTier` 未知时**必须**先调 `python3 scripts/setup_auto_router.py --tier --json`（Windows 可用 `python`，按 `configRev` 会话内缓存）。仅查实 `paid` 进主动重型路由，`free`/失败/未知走顺序分批且不亮重型徽标。

| 任务特征 | 调度徽标 / 轨道 | 执行动作 |
| --- | --- | --- |
| 需求模糊、边界未定 | `[agy-cmd → /grill-me 追问]` | **两类未知二分法**：代码/配置可查实的事实**先只读查完、严禁问用户**；仅把不可推导的产品偏好与取舍合进 `ask_question`（推荐项置顶 `(Recommended)`） |
| 改 ≥3 文件、公共接口或高风险 | `[agy-cmd → /plan 审批]` | 只读定范围（`apply_edits` 按文件计），交 `RequestFeedback: true` 的 `decision-complete` 计划；只读拒写正文交方案等待。多模块/批量写入同步完成准入并标注 `获批执行轨`（亦支持 `/swarm execute our plan`）；开「计划获批自动 Boost」则按钩子单次派工 |
| 单项独立旁支调查 | Subagents | 主线程有余量时 `invoke_subagent` 派 1 个可用内置角色，写清范围与证据，主线程核对 |
| ≥5 同质对象同规则检查 | 默认顺序分批；准入后 `[agy-cmd → /run-workflow]` | 纯匹配用本地命令；只读准入直启、写入获批直启。先读 `run-workflow`，按菱形骨架 + 首轮 `CAP` + Fan-in 计数核对 + 分层汇聚执行（模板见 [multi-agent-playbooks.md](references/multi-agent-playbooks.md)）。编码选内置 `self`，只读选内置 `research`（1× 原价）；高精度用 `model="inherit"`（靠省略继承则省略） |
| 独立 Lane（多模块写码、多视角评审/排障、Best-of-N） | 默认单写手；准入后 `[agy-cmd → /swarm]` | 先过假边与隐式资源边否决门（前后强依赖/紧耦合禁强并行），完成 Pre-flight（接口、`OWNS`/`MUST NOT TOUCH`/`DONE MEANS`、验证命令）。**显式工具调用授权**：仅当同时满足 ① `planTier=paid`、② App 且 `swarm` 可用、③ 通过否决门与 Pre-flight、④ 纯只读或写入已获 `/plan` 批准时，**直接调 `swarm` 工具（`title`+`add`，多写手用 `workspace:"share"`）启动**（若技能列表存在 `swarm_pane` 则先读；默认省略 `model`，若含 `swarm_monitor` 同轮以 `monitor` 启动；若返回 `open_board` 末行原样输出；免费/IDE/未读本技能严禁私调）。模板与选模见 [multi-agent-playbooks.md](references/multi-agent-playbooks.md) |
| 长程 `/goal` 治理或重构 | 跟随原生 `/goal` | `/grill-me`、`/plan` 及产品决策/破坏性迁移/改外部合同禁擅自落地，记待确认清单并跳过继续其他独立任务（主路径受阻、无独立任务或只读 Plan Mode 时停下）。单仓独立 worktree 每批 commit + 硬停止条件，见 [multi-agent-playbooks.md](references/multi-agent-playbooks.md)「Goal · 长程治理闭环」 |
| 动态网页 / 交互图表 | `[agy-cmd → /browser]` / `[agy-cmd → /generative_ui]` | 委派 `browser`；App 支持时读 `generative_ui` |
| 长对话需压缩释上下文 | `[agy-cmd → 建议 /compact]` | 全套餐开放，仅 App（`v2.21.0+`）/ CLI（`v1.2.15+`）句首发送。引导复制 `/compact` 或 `/compact <保留重点与后续任务>`，勿手写长总结；IDE/未开放改给精简交接摘要与新会话 `@` 引用 |
| 疑难或反复卡壳（免费 ≥2 / 付费 ≥3 震荡，连败 ≥3 或跨 ≥2 轮） | 套餐感知自动派工 | 按钩子：会员 `[agy-cmd → 自动 Boost]` 派 `DeepInvestigator`（只读/待审）或 `DeepCoder`（已授权）；免费 `[agy-cmd → 自动换视角排查]` 派内置只读 `research`（1×）。活跃 Swarm 及 Worker 由钩子豁免 |
| 改码/修错后测试未绿 | Stop 自动续跑监工 | 验证未绿自动续跑；问原因、只读探测或等确认放行。获批计划漏测提醒补验 1 次；开交付门禁全套餐改后必测 |

### 模式 C：指令选型参谋（按需读单卡）

- **分流口诀**：日常留主会话（Orchestrator 由 Neon 规划、Hydrogen 执行）；单项旁支用 Subagent；单点疑难用 `/boost`；独立 Lane 并行或跨模型审 Diff 用 `/swarm`；同质批处理用 `/run-workflow`；跨天里程碑用 `/teamwork`；模糊先 `/grill-me`，多文件先 `/plan`；长对话用 `/compact`（仅 App/CLI）。
- **按需查卡（免整本读）**：
  - 指令对比、全量速查、SSH/Remote 或 CLI 边界 → [指令速查矩阵](references/desktop-commands-matrix.md)。
  - 假边检查、Gemini 4 三层选模、Swarm 6 套模板、Workflow 菱形/收敛模板、`/goal` 治理模板 → [多智能体与 Swarm 模板](references/multi-agent-playbooks.md)。
