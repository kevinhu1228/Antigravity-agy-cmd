<div align="center">

**简体中文** · [English](README.md)

<img src="assets/logo.svg" alt="agy-cmd logo" width="80" />

# agy-cmd

**Google Antigravity 桌面端 / IDE 护航插件：测试没过不许停 · 卡壳换视角排查 · 免费号防报错 · 审批零偷跑**

[![Clones](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/zou172866/repo-traffic-archive/main/badges/Antigravity-agy-cmd.json)](https://github.com/zou172866/Antigravity-agy-cmd)

[快速安装](#快速安装) · [核心功能](#核心功能) · [命令行管理](#命令行管理)

</div>

---

## 为什么装 agy-cmd？

测试还红着，AI 已经客客气气向你汇报“修改完成”。
免费号刚碰到付费口令，屏幕立刻甩出一串报错。
只读模式下方案写不进磁盘，它干脆想跳过审批直接改代码。
同一个 Bug 连改三遍越改越乱，它还在原地打转。

**`agy-cmd` 给 Google Antigravity 桌面版 / IDE 装上护栏。** 装好即用，后台静默值守：

- **按任务自动选轨**：小改动直接出活，大改动先交方案，同类批量或独立模块按条件匹配内置流程。
- **测试没过继续修**：改完代码若验证还挂着，钩子立刻拦住收工，推着 AI 修到全绿或达到上限。
- **卡壳自动换视角**：连改两轮还红，立刻叫停盲改。免费版派只读角色查根因，会员版可自动调度 Boost 子智能体。
- **审批锁死防偷跑**：只读 Plan Mode 写不了方案文件时，强制在聊天正文列出方案等你点头，硬拦截 `exit_plan_mode`。
- **免费账号零误触**：出厂默认关闭付费口令，单会话顺序落地，保住周配额也保住不报错。
- **强规划 · 轻执行三档切换**：高思考单模型主会话定细方案，内置 6 维智能成本门控（自动跳过原生 Orchestrator、微调小改与紧耦合排错；有价差时多文件/大任务直派，全自动单文件按 XHigh ≥60k / 常规 ≥100k 放行，同价模型仅 ≥120k 超长窗口才隔离），仅在划算时委派官方内置 `self`（`flash` / `flash_lite`，1× 原价，避开自定义 Agent 历史 4× 溢价风险）落地改码跑测。
- **侧栏面板随时调**：重试次数、测试门禁、强规划轻执行、会员档位和在线自更新，都在右侧面板点完即生效。

## 快速安装

环境要求：**Google Antigravity 桌面版**、**Node.js 20+**、**Python 3.8+**。

打开终端，跑一行对应系统的固定版本安装命令（下载同源 `SHA256SUMS.txt` 并校验正式发行 ZIP 摘要后才解压安装），然后重启或刷新 Antigravity 窗口。

**Windows（PowerShell 一行直装）：**

```powershell
irm https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v2.14.12/install.ps1 | iex
```

**macOS / Linux（一行直装）：**

```bash
curl -fsSL https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v2.14.12/install.sh | sh
```

### 其他安装方式

- **离线稳定包（带 SHA-256 验签）**：从 [GitHub Releases](https://github.com/zou172866/Antigravity-agy-cmd/releases/latest) 下载正式 ZIP 与 `SHA256SUMS.txt`：
  - 先验签再装：Windows 运行 `.\install.ps1 --archive .\agy-cmd-v2.14.12.zip --checksums .\SHA256SUMS.txt`，macOS / Linux 运行 `sh ./install.sh --archive ./agy-cmd-v2.14.12.zip --checksums ./SHA256SUMS.txt`。
  - 或解压后在目录内运行 `.\install.ps1`（Windows）/ `sh ./install.sh`（macOS / Linux）。
- **手动克隆仓库**（含 `.git` 目录时，面板在线自更新会自动关闭以防覆盖源码；后续用 `git pull` 更新，或改用上方一行直装）：

```powershell
git clone https://github.com/zou172866/Antigravity-agy-cmd "$HOME\.gemini\config\plugins\agy-cmd"
python "$HOME\.gemini\config\plugins\agy-cmd\skills\agy-cmd\scripts\setup_auto_router.py" --install
```

Linux / macOS / SSH 宿主机若无 `python` 软链，把命令里的 `python` 换成 `python3`。通过 `agy plugin install` 或官方 Marketplace 安装的用户，请直接用插件管理器更新。

- **只装纯文字规则**（不含自动续跑钩子和右侧面板）：

```bash
npx -y skills add zou172866/Antigravity-agy-cmd -g --all
python ~/.agents/skills/agy-cmd/scripts/setup_auto_router.py --install --standalone
```

## 装好先看这两项

出厂默认设为**「免费版保护」**与**「最多自动重试 3 次」**。打开右侧边栏的「agy-cmd 自动路由」面板（或点击聊天里的 `sidecar://agy-cmd/panel/`），确认两件事：

1. **自动重试次数**：可选不用重试（0 次）、指定次数（1～50 次）或一直重试。
2. **账号档位**：开通了 Google AI Pro / Ultra 的用户，切到「Pro / Ultra 会员」即可开启 Boost 自动接入。遇到竞态、死锁等疑难排查，或多次修错未果时，插件会自动调度 `DeepCoder` / `DeepInvestigator`。面板里的「计划获批后自动使用 Boost」默认关闭；手动打开后，你点「批准」或回复“按计划执行”，插件会提示 `[agy-cmd → 计划获批，自动 Boost]` 并单次派工（调用报错再回退常规工具，后台唤醒不重复触发）。

## 核心功能

### 1. 小事直出，大事先审

- **1～2 文件小改、问代码、本地查找**：直接给答案，零弹窗、零徽标。
- **需求没说清**：先出精简选择题对齐关键边界（独立问题可合并追问），少做无用功。
- **3 个及以上文件或高风险改动**：先写方案等你批。只读模式建不了方案文件，正文照样写出方案等你拍板，绝不偷偷绕过。多模块或 ≥5 项批量写入会在提交计划时一并完成重型准入与车道/分片拆分，标明 `获批执行轨：[agy-cmd → /swarm]` 或 `[agy-cmd → /run-workflow]`，获批即自动直启（App 仍支持手动 `/swarm execute our plan`）；普通计划若开启获批自动 Boost，会自动单次派工并保住后台唤醒后的 `Stop` 续跑状态。
- **单点旁支与批量作业**：查一条复杂调用链或验一个页面，可派单名子智能体分担。5 个以上同类对象按默认顺序分批；遇到候选重型任务时插件会通过 `--tier --json` 自动核验套餐，付费档且 App 开放能力时，纯只读批量审计直接启动 `/run-workflow` 汇总结构化结果，写入类在 `/plan` 获批后直接启动。
- **独立车道与长程工程**：互不撞文件的多模块写码、多视角只读评审或 Best-of-N 择优，在付费 App 通过负向否决门与 Pre-flight 后，由 `agy-cmd` 技能显式授权直接调 `swarm` 启动（若运行时技能列表含 `swarm_pane` 则先读；纯只读直启，写入类获批直启；内置 6 套模板、Gemini 4 三层选模与启动前自检）。免费档、IDE 或紧耦合改动留在主会话 / Orchestrator，单点死磕走 `/boost`，跨天里程碑工程走 `/teamwork`。活跃 `/swarm` 会话及 Worker（含 `fork`）由钩子自动放行，不打断留言板与前缀缓存。[指令速查矩阵](skills/agy-cmd/references/desktop-commands-matrix.md) · [多智能体与 Swarm 模板](skills/agy-cmd/references/multi-agent-playbooks.md)
- **动态网页与交互图表**：自动唤起内置浏览器或生成可交互画面。
- **自然语言对话压缩引导**：提出“帮我压缩本次对话 / 总结并释放上下文”等诉求时，零稳态开销钩子自动识别并在 App / CLI 给出可复制的 `/compact` 或 `/compact <保留重点与后续任务>`（避免模型手写长摘要白占窗口，同时清晰说明宿主暂不支持插件自动执行）；IDE 或宿主未开放时自动切换为精简交接摘要 / 新开会话 `@` 引用指引。

### 2. 测试没过，不准收工

只要你让 AI 改代码或修错，测试还没绿，`Stop` 钩子就会把它拉回来继续查、继续修，直到全绿或用完重试额度。

想把关更严，打开面板里的**「交付前强制测试门禁」**（默认关闭，全套餐可用）。开启后，只要当轮实质改过源码：

- **有自定义命令或项目现成测试**：最后一次改码之后必须跑通全部验证（支持单条或 `&&` 组合，如 `npm run typecheck && npm test`）才准交卷。漏跑会拦回补测，跑挂按重试额度修到全绿；未测源码改动在 `/compact` 压缩后也会自动接力保留（Monorepo 已跑绿的子包不重跑，显式豁免轮次不复活）。
- **项目无测试且未填自定义命令**：保守放行，不私改仓库测试结构，交付末尾明确写出缺测项和原因。
- **单轮临时豁免**：提问时顺口带一句 `这次跳过测试`，当轮直接放行。

免费模式下执行已批准的计划时，若确实改了源码却漏跑现成检查，插件也会在现有额度内提醒补验一次。纯文档改动、用户取消或等待审批，一律不打扰。

以下四种场景，插件立刻放行停机：

- 你只是提问或只读探测，没要求改代码（如“为什么报错了”“跑一下测试看看”）。
- AI 刚发出修改方案，正在等你拍板。
- AI 缺信息停下来等你回答。
- 你手动点了停止按钮。

单轮想临时改额度，直接说 `这次最多重试 5 次`、`这次一直重试` 或 `这次不用重试`，仅对当次生效。

### 3. 免费护航与卡壳换脑

- **套餐与配额**：`/boost` 和 `/teamwork` 属于付费功能，`/swarm` 与 `/run-workflow` 在 App 全套餐开放。免费模式下插件默认顺序执行，帮免费号省下周配额；在支持的 App 会话里你仍可手动点名使用后两项。IDE 或宿主能力未知时，路由稳妥留在主会话。[官方套餐对照](https://antigravity.google/docs/boost/) · [工作流说明](https://antigravity.google/docs/dynamic-workflows/)
- **可选写前计划冷审与交付盲审**：全套餐均可在侧栏或 CLI 按需开启（默认均关闭）：① **写码前计划冷审**在 ≥3 文件/高风险方案等待审批前或轻执行派发前，最多调度 1 轮官方内置只读 `research`（1× 原价）做零聊天历史盲审，排查隐含假设、遗漏需求与边界矛盾（单轮说「跳过计划审查」可豁免）；② **改码后独立盲审**在获批计划或轻执行 `self` 完工后，按批准计划条款 vs 实际 Diff 逐条核销（`已实现 / 遗漏 / 偏离原方案`），同时保留测试断言弱化审计、原始终端证据核验与 `Stop` 阶段真实调起核验（漏调 `research` 最多提醒补验 1 次）；③ 兼容 Plannotator 等外部工具导出的结构化批注/划选打回意见，准确判为「打回修订」防误触发轻执行或自动 Boost。宿主没提供 `research` 时，主 Agent 如实声明跳过、不阻断流程。
- **卡壳止损**：免费版或关 Boost 时，命令连挂 3 次或连改 2 轮仍红，立刻停下盲改，转交只读角色排查根因。会员开 Boost 后，遇到明确疑难任务、连挂 3 次或连改 3 轮仍红（给 Orchestrator 原生“失败 2 次回交 Neon”留出自愈空间），自动派 `DeepInvestigator` / `DeepCoder` 接力，主会话验收结果。

历史设计与调研归档：[多智能体路由调研](https://github.com/zou172866/Antigravity-agy-cmd/blob/v2.14.12/docs/research/multi-agent-routing-best-practices.md) · [免费档 v2.3 设计提案](https://github.com/zou172866/Antigravity-agy-cmd/blob/v2.14.12/docs/proposals/free-tier-v2.3.md)

### 4. 右侧面板与一键自更新

- **即点即生效**：重试次数、触发范围、测试门禁、更新下载源和账号档位，全在右侧「agy-cmd 自动路由」面板可视化开关。
- **Ed25519 验签 + SHA-256 在线自更新**：点面板右上角「检查更新」即可实时拉取经离线私钥签名的 `latest.json` 清单（支持 `auto` / `official` / `cn` 多源镜像与严格重定向白名单，遇线上新版可原地刷新一步确认安装）并一键升级。先验证清单 Ed25519 签名、再核验 `.zip` 的 SHA-256 摘要，出错自动回滚。后台定期检查默认开启，可通过面板开关、`--auto-update-check off` 或环境变量 `AGY_CMD_DISABLE_AUTO_UPDATE_CHECK=1` 关闭。面板另设「自动静默更新」开关（默认关闭），开启后仅自动升级同主版本且通过 Ed25519 验签与 SHA-256 校验的 Release，单版本失败自动熔断。
- **克制的 Star 提醒**：面板右上角可随时点 `★ Star` 关注更新。累计替你自动续跑救场满 3 次后轻提示一次，点过或关闭就永久收起。
- **聊天直调**：直接在对话里说“把自动重试改成 5 次”“开启 Boost 接入”或“列出 Antigravity 内置斜杠指令的区别”，AI 会直接改好或给出对照。

## 命令行管理

除了点面板和在聊天框口头交代，也能在终端用脚本直接管：

```bash
# 极速只读查询当前套餐档位、Boost 开关与配置修订号（免目录扫盘）
python skills/agy-cmd/scripts/setup_auto_router.py --tier --json

# 查看插件状态与当前设置
python skills/agy-cmd/scripts/setup_auto_router.py --status

# 修改自动重试次数（off / 1..50 / infinite）与触发范围（smart / all_failures / goal_only）
python skills/agy-cmd/scripts/setup_auto_router.py --auto-retry off
python skills/agy-cmd/scripts/setup_auto_router.py --auto-retry 5 --retry-scope smart
python skills/agy-cmd/scripts/setup_auto_router.py --auto-retry infinite

# 切换免费版或会员版，并可选控制计划获批后自动 Boost / 卡壳换视角 / Plan Mode 兜底
python skills/agy-cmd/scripts/setup_auto_router.py --plan-tier free
python skills/agy-cmd/scripts/setup_auto_router.py --plan-tier paid --boost on
python skills/agy-cmd/scripts/setup_auto_router.py --boost-after-plan-approval on
python skills/agy-cmd/scripts/setup_auto_router.py --free-fallback on --plan-fallback on

# 清空累计自动重试统计（不改账号档位与 Boost）
python skills/agy-cmd/scripts/setup_auto_router.py --reset-stats

# 开关交付前强制测试门禁（默认关闭），可选配置自定义验证命令
python skills/agy-cmd/scripts/setup_auto_router.py --delivery-test-gate on
python skills/agy-cmd/scripts/setup_auto_router.py --delivery-test-cmd "npm run typecheck && npm test"
python skills/agy-cmd/scripts/setup_auto_router.py --delivery-test-gate off

# 全套餐开启写码前计划冷审（默认关，审批或轻执行前最多 1 轮内置只读 1x research）
python skills/agy-cmd/scripts/setup_auto_router.py --pre-plan-review on

# 全套餐开启计划或轻执行完工后一次独立盲审（内置只读 1x research，含批准计划条款 vs Diff 防跑偏核销）
python skills/agy-cmd/scripts/setup_auto_router.py --free-plan-review on

# 强规划 · 轻执行三档（off / plan_approved / auto）与内置 self 档位（1x 原价：flash / flash_lite）
python skills/agy-cmd/scripts/setup_auto_router.py --light-executor plan_approved --light-executor-model flash
python skills/agy-cmd/scripts/setup_auto_router.py --light-executor auto --light-executor-model flash_lite
python skills/agy-cmd/scripts/setup_auto_router.py --light-executor off

# 开关后台定期自动检查新版本（默认开启）
python skills/agy-cmd/scripts/setup_auto_router.py --auto-update-check off
python skills/agy-cmd/scripts/setup_auto_router.py --auto-update-check on

# 开关同主版本 + Ed25519/SHA-256 静默自动更新（默认关闭），并指定下载源（auto / official / cn）
python skills/agy-cmd/scripts/setup_auto_router.py --auto-update-install on
python skills/agy-cmd/scripts/setup_auto_router.py --auto-update-install off
python skills/agy-cmd/scripts/setup_auto_router.py --update-source auto

# 检查插件文件完整性与本机同步
python skills/agy-cmd/scripts/setup_auto_router.py --sync-check

# 停用插件
python skills/agy-cmd/scripts/setup_auto_router.py --remove
```

运行全量测试（Node + Python `-B`）与官方插件严格校验（源码仓库与解压后的发行 ZIP 根目录均可直接运行）：

```bash
npm test
python3 -B -m unittest discover -s test -p "test_*.py" -v
agy plugin validate --strict .
```

仅源码仓库维护校验（发行 ZIP 不含 `scripts/`）：

```bash
npm run version:check
npm run pack:release
```
