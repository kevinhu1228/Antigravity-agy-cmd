# Antigravity 指令速查与 agy-cmd v5 命令行管理

查询桌面端 / IDE 内置斜杠指令差异、CLI 专属命令边界，或通过命令行配置 `agy-cmd` 时读取本卡。

---

## 一、高频易混斜杠指令对照

### 1. 动工前规划：`/grill-me` vs `/plan`
- **`/grill-me`**：需求还在毛坯阶段、输入输出或验收边界未定；先只读查清代码事实，仅把不可推导的产品取舍用 `ask_question` 追问收口。
- **`/plan`**：目标已明确，但涉及 ≥3 文件、公共接口或高风险改动；先只读定界并提交 `RequestFeedback: true` 的实施计划，等用户批准再写码。只读 Plan Mode 拒写时直接在正文交方案等待，禁调 `exit_plan_mode` 绕过。

### 2. 单会话与五条自治命令

| 能力 | 适用场景 | 典型支持端与门槛 | 无对应能力时的默认路径 |
| --- | --- | --- | --- |
| 主会话 / Orchestrator | 日常开发默认留主会话 | 全端 | 直接在主会话分步完成 |
| Subagents (`invoke_subagent`) | 单项独立旁支调查或轻执行（优先内置 `research` / `self`，1× 配额） | App / CLI / IDE | 留在主会话顺序完成 |
| `/goal` | 单一明确目标长程持续推进（按测试或产物验收） | App / CLI / IDE，全套餐 | 普通会话按同一验收条件分批推进 |
| `/boost` | 竞态、死锁等单点疑难多假设挑战 | App / CLI / IDE，付费 | 提可反驳假设，用同一复现实验逐项排除 |
| `/swarm` | 互不撞文件的独立 Lane（多模块写码、多视角只读评审、Best-of-N） | App（侧栏 Board/Members/Graph）、CLI 预览 | 单写手分模块落地，按需补只读复核 |
| `/run-workflow` | ≥5 项同质对象批量检查并代码汇总结果 | App / CLI | 主会话顺序分批；纯文本匹配直接用本地命令 |
| `/teamwork` | 跨天、多里程碑大型重构与分阶段审计 | App / CLI / IDE，付费 | 在实施计划中拆里程碑，用 `PROGRESS.md` 交接 |

### 3. 定时与对话减负
- **`/schedule` vs `/automation`**：`/schedule` 绑定当前会话（一次性倒计时或轻量 Cron，全端可用）；`/automation` 是独立后台常驻定时流（关窗继续跑，仅桌面 App）。
- **`/btw` vs `/compact`**：`/btw` 在侧栏开只读旁支提问不污染主线；`/compact`（仅 App / CLI，须由用户在句首发送）把长历史压成检查点释放上下文空间（IDE 改用新窗口 `@` 引用历史会话或整理精简交接摘要）。
- **其他内置指令**：`/browser`（内置浏览器交互核验）、`/generative_ui`（App 交互式 HTML 图表）、`/learn`（沉淀规则）、`/plugin`（插件管理）。

---

## 二、桌面端无 CLI 专属斜杠指令（严禁推荐）

桌面端聊天框**没有** `/undo`、`/rewind`、`/branch`、`/fork`、`/clear`、`/new`、`/resume`、`/switch`、`/effort`、`/codesearch`、`/diff`、`/statusline`、`/title`、`/voice`、`/exit`。用户询问时按桌面界面引导：
- **撤回 / 回滚**：点聊天历史旁的回退按钮，或在 Review Changes 面板拒绝单文件修改。
- **对话分叉**：新开对话窗口，输入 `@` 引用刚才的历史对话继续试另一套方案。
- **切模型强度 / 看配额**：在输入框下方模型选择器切档位，在左侧 Settings 看配额。

---

## 三、`agy-cmd` v5 命令行管理（纯 Node 20+）

脚本路径：`skills/agy-cmd/scripts/setup-auto-router.mjs`（不在插件目录内时传绝对路径）。

```bash
# 安装 / 原地升级插件并注册到 config.json（自动保留原 enabled 状态）
node skills/agy-cmd/scripts/setup-auto-router.mjs --install

# 查看安装状态、插件版本与当前开关配置
node skills/agy-cmd/scripts/setup-auto-router.mjs --status

# 停用插件（在 config.json 设 enabled: false，不删除用户配置）
node skills/agy-cmd/scripts/setup-auto-router.mjs --remove

# 开关 7 条工程规则（on / off，写入 plugin_data/agy-cmd/settings.v5.json）
node skills/agy-cmd/scripts/setup-auto-router.mjs --repro-before-fix on
node skills/agy-cmd/scripts/setup-auto-router.mjs --anti-bloat-guard on
node skills/agy-cmd/scripts/setup-auto-router.mjs --confirm-requirements on
node skills/agy-cmd/scripts/setup-auto-router.mjs --dev-worktree on
node skills/agy-cmd/scripts/setup-auto-router.mjs --external-review on --external-reviewer codex --external-review-effort codex_63_ultra
node skills/agy-cmd/scripts/setup-auto-router.mjs --external-review on --external-reviewer custom --external-reviewer-custom "用本地异构 CLI 审 diff 并在隔离目录跑复现测试"
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor on --light-executor-model flash
node skills/agy-cmd/scripts/setup-auto-router.mjs --plain-explain on

# 更新设置
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-update-check on
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-update-install off
node skills/agy-cmd/scripts/setup-auto-router.mjs --update-source auto
```

> 说明：`v5` 已退役所有 v4 重型参数（如 `--auto-retry`、`--plan-tier`、`--boost`、`--delivery-test-gate`、`--standalone` 等），传入未识别参数会直接报错并非零退出。
