<div align="center">

**简体中文** · [English](README.md)

<img src="assets/logo.svg" alt="agy-cmd logo" width="80" />

# agy-cmd

**Google Antigravity 桌面端 / IDE 护航插件：测试没过不许停 · 卡壳换视角排查 · 免费号防报错 · 审批零偷跑**

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)
[![Glama MCP](https://glama.ai/mcp/servers/zou172866/Antigravity-agy-cmd/badges/score.svg)](https://glama.ai/mcp/servers/zou172866/Antigravity-agy-cmd)
[![Clones](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/zou172866/repo-traffic-archive/main/badges/Antigravity-agy-cmd.json)](https://github.com/zou172866/Antigravity-agy-cmd)
[![Sponsor](https://img.shields.io/badge/Sponsor-❤_赞助支持-ec4899.svg)](#赞助与支持)
[![QQ 群](https://img.shields.io/badge/QQ交流群-1131633447-12B7F5.svg)](#社群交流与定制合作)
[![WeChat](https://img.shields.io/badge/微信交流_&_定制-zhijianzhizou-07c160.svg)](#社群交流与定制合作)

[快速安装](#快速安装) · [怎么更新](#怎么更新) · [核心功能](#核心功能) · [近期更新](#近期更新) · [赞助支持](#赞助与支持) · [交流群与定制](#社群交流与定制合作) · [搭配 agy-dart](https://github.com/zou172866/Antigravity-agy-dart) · [命令行管理](#命令行管理)

</div>

---

## 快速安装

如果主分支的版本尚未发布，请使用[最新正式版](https://github.com/zou172866/Antigravity-agy-cmd/releases/latest)对应的安装命令。

**Windows、macOS、Linux 的 x64 和 ARM64 用户**可以用下面的命令安装 Go 版。安装器会核对 `SHA256SUMS.txt` 并按平台选择 ZIP。macOS 和 Linux 需要 `unzip`。重启 Antigravity 后生效。通用 ZIP 和源码安装仍需 Node.js 20+。

```powershell
# Windows（PowerShell 一行直装）
irm https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v4.1.0/install.ps1 | iex
```

```bash
# macOS / Linux（一行直装）
curl -fsSL https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v4.1.0/install.sh | sh
```

**装好即刻生效：** 默认开启**「免费版保护」**、**「自动重试 3 次」**与**「防偷懒/防伪绿守卫（0 额外额度）」**——改完代码测试仍红、试图写 `|| true` 造假通过或留下未实现假桩时自动拦回修到全绿；右侧边栏的 **agy-cmd 自动路由**面板（`sidecar://agy-cmd/panel/`）可随时调参。

<details>
<summary>其他安装方式（离线 SHA-256 稳定包、Git 克隆、纯文字规则、可选 MCP stdio）</summary>

- **离线稳定包（校验 SHA-256）**：从 [GitHub Releases](https://github.com/zou172866/Antigravity-agy-cmd/releases/latest) 下载正式 ZIP 与 `SHA256SUMS.txt`：
  - 下例使用通用包。要安装 Go 版，把文件名换成与系统匹配的平台包，如 `agy-cmd-v4.0.2-windows-amd64.zip` 或 `agy-cmd-v4.0.2-darwin-arm64.zip`。Windows 运行 `.\install.ps1 --archive .\agy-cmd-v4.1.0.zip --checksums .\SHA256SUMS.txt`，macOS / Linux 运行 `sh ./install.sh --archive ./agy-cmd-v4.1.0.zip --checksums ./SHA256SUMS.txt`。
  - 或解压后在目录内运行 `.\install.ps1`（Windows）/ `sh ./install.sh`（macOS / Linux）。
- **手动克隆仓库**（含 `.git` 目录时，面板在线自更新会自动关闭以防覆盖源码；后续用 `git pull` 更新，或改用上方一行直装）：

```powershell
git clone https://github.com/zou172866/Antigravity-agy-cmd "$HOME\.gemini\config\plugins\agy-cmd"
node "$HOME\.gemini\config\plugins\agy-cmd\skills\agy-cmd\scripts\setup-auto-router.mjs" --install
```

通过 `agy plugin install` 或官方 Marketplace 安装的用户，请直接用插件管理器更新。

- **只装纯文字规则**（不含自动续跑钩子和右侧面板）：

```bash
npx -y skills add zou172866/Antigravity-agy-cmd -g --all
node ~/.agents/skills/agy-cmd/scripts/setup-auto-router.mjs --install --standalone
```

- **可选独立 MCP stdio 服务**（供外部 MCP 客户端或协议扫描按需接入；Antigravity 桌面端默认不挂载 `mcp_config.json`，保持 0 常驻前缀 Token）：在克隆目录运行 `node mcp/server.mjs`（容器或临时沙盒可加 `--sandbox-tmp`）。

</details>

## 怎么更新

**从 v2 切换到 Go**　先结束活动任务，备份设置与会话，重新运行[一行安装命令](#快速安装)，再重启 Antigravity。使用自定义配置或状态目录时保留原参数，状态目录应放在插件目录外。跨主版本不会静默升级。在 v2 面板手动更新会保留 Node.js 通道。

- **方式一：右侧面板一键更新（最省事，推荐）**：打开右侧 **agy-cmd 自动路由**面板，点右上角 **「检查更新」**，检测到新版后点 **「立即更新」** 即可。下载慢时可在面板切换 **「自动 / 官方 / 国内镜像」**；后台定期检查默认开启，想自动装好同主版新发布可按需打开 **「自动静默更新」**（默认关闭）。静默更新要求 Ed25519 签名和 ZIP 的 SHA-256 摘要验证通过。替换失败会尝试回滚。
- **方式二：终端重跑一行安装命令**：直接重新执行上方 [快速安装](#快速安装) 里的最新版 PowerShell / Shell 命令即可原地升级，随后刷新或重启 Antigravity 窗口。
- **特殊安装方式与兜底**：
  - **手动 `git clone` 装的**：插件目录带 `.git` 时面板自更新会自动关闭以防覆盖源码；请执行 `git pull`，再跑 `node skills/agy-cmd/scripts/setup-auto-router.mjs --install`。
  - **通过 `agy plugin install` 或官方 Marketplace 装的**：直接在 Antigravity 插件管理器里更新。
  - **离线更新**：到 [GitHub Releases](https://github.com/zou172866/Antigravity-agy-cmd/releases/latest) 下载正式 `.zip` 与 `SHA256SUMS.txt`，按上方折叠区里的 `--archive` / `--checksums` 命令校验安装。
  - **旧版跨版兜底（`<= v2.8.1`）**：从 `v2.8.1` 及更早版本直接跨版点面板更新若提示 `incomplete`，改跑一次方式二的一行安装命令即可一步升齐。

## 为什么装 agy-cmd？

测试还红着 AI 就宣告“修改完成”、用 `|| true` 或改弱断言造假绿灯、只读 Plan Mode 写不了文件就想跳过审批、同一个 Bug 盲改三轮原地打转、免费号误触付费口令直接报错——**`agy-cmd` 后台静默值守，一次装好兜住这些翻车：**

- **按任务自动选轨**：小改动直出，≥3 文件或高风险改动先交方案，批量与多模块任务自动匹配内置流程。
- **测试没过不准收工**：改码后验证仍红时，`Stop` 钩子自动拦回排查修复，直到全绿或达到上限。
- **防偷懒 / 防伪绿 & 严格交付**：默认零额外额度拦下假通过命令、改弱测试断言、未实现假桩和零改动谎报完工；按需一键开启「严格交付模式」还能自动联动测试门禁与独立盲审。
- **卡壳自动换视角**：连挂即叫停盲改——免费版转只读查根因，会员版自动调度 Boost 子智能体。
- **审批锁死 & 免费护航**：只读 Plan Mode 强制正文交方案并硬拦 `exit_plan_mode`，出厂默认关闭付费口令保住周配额。
- **强规划 · 轻执行与侧栏面板**。在右侧面板选择派工模式和内置助手档位（`flash`、`flash_lite`、`same_low`）。默认关闭，设置可随时调整。
- **禁止自动调用子智能体**。在「账号档位与计划执行」中开启，默认关闭。开启后，同模型助手、轻执行、Boost、卡壳排查、独立审查、团队和工作流都要由你当轮明确要求。说「请派一个子智能体检查测试」只授权一次，失败后由主会话接手。说「继续」、批准计划或询问用法都不会放行。需要盲审时保留人工待审状态，测试要求照常生效。关闭开关即可恢复原有派工设置。

## 装好先看这两项

打开右侧边栏的「agy-cmd 自动路由」面板（或点击聊天里的 `sidecar://agy-cmd/panel/`），按需确认两项：

1. **自动重试次数**：可选不用重试（0 次）、指定次数（1～50 次，默认 3 次）或一直重试。
2. **账号档位**：开通了 Google AI Pro / Ultra 的用户，切到「Pro / Ultra 会员」即可开启 Boost 自动接入，在竞态、死锁等疑难排查或多次修错未果时自动调度 `DeepCoder` / `DeepInvestigator`。面板里的「计划获批后自动使用 Boost」默认关闭；手动打开后，点「批准」或回复“按计划执行”会提示 `[agy-cmd → 计划获批，自动 Boost]` 并单次派工（调用报错回退常规工具，后台唤醒不重复触发）。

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

### 3. 防偷懒 / 防伪绿守卫与严格交付

- **防偷懒 / 防伪绿守卫（默认开启，0 额外额度）**：纯本地确定性规则，不额外调用模型，直接挡住 4 类常见“敷衍交差”行为（可在面板或通过 `--integrity-guard off` 关闭）：
  - **硬拦伪绿测试命令**：AI 在测试命令后偷偷拼 `|| true`、`; exit 0`、`; $LASTEXITCODE = 0`、`| cat` 等掩盖失败退出码的写法时，直接拒绝执行。
  - **拦住改弱测试与篡改配置**：试图删减/放宽已有测试断言、绕道用 shell 偷改测试文件，或动测试/Lint 配置（`package.json`、Jest/Vitest/ESLint/Pytest 等）时，强制弹出确认。
  - **拦住假实现占位桩**：新写入 `NotImplementedError`、`unimplemented!()`、`panic("not implemented")` 等未实现假桩时，交卷阶段自动拦回补全（合法抽象接口、注释或你明确要搭脚手架的除外）。
  - **拦住零改动谎报完工**：你让它直接修代码，它一个文件没改、也没派子任务就宣称“已修好”时，自动拦回核实；同时精确区分多包目录、测试套与单测子集，避免跑错子集充全量通过。
- **严格交付模式（默认关闭，全套餐可按需开启）**：在面板打开「严格交付模式」或跑 `--strict-delivery on`，一键开启两道联防：
  - **自动生效测试门禁**：无需反复改写你原来的门禁开关和自定义命令，交付前自动强制跑通验证。
  - **多文件 / 多需求自动盲审**：当次修改 ≥2 个源码文件、包含多项需求或仍有未测范围时，自动派官方内置只读 `research`（1× 原价，最多 1 次初审 + 2 轮修后复审）核对交付质量；钩子会自动把宿主核验过的**原始需求、实际改动文件清单和测试结论**注入给盲审助手，防编造、防跑偏。若审查后又改了源码，旧通过记录自动作废，必须重新验收；单轮想跳过直接说 `跳过盲审`。

### 4. 免费护航与卡壳换脑

- **套餐与配额**：`/boost` 和 `/teamwork` 属于付费功能，`/swarm` 与 `/run-workflow` 在 App 全套餐开放。免费模式下插件默认顺序执行，帮免费号省下周配额；在支持的 App 会话里你仍可手动点名使用后两项。IDE 或宿主能力未知时，路由稳妥留在主会话。[官方套餐对照](https://antigravity.google/docs/boost/) · [工作流说明](https://antigravity.google/docs/dynamic-workflows/)
- **强规划 · 轻执行** 有关闭、获批后派工和全自动三档。全自动模式下，小改、只读检查、紧密关联的排错和范围不清的任务留在主会话。文件数量和上下文长度都不能单独触发派工。多目标任务还需要明确的实现或测试工作。单文件任务需同时包含开发与测试，并达到 XHigh 60k 或常规 100k 上下文。同价模型仍需 120k，原生 Orchestrator 自动跳过。
- **复用 Flash**。自动派工和计划获批后，同一任务的续改、复验优先通过 `send_message` 交给已确认的原 `flash` 子代理。新任务或找不到可靠回执时按原规则派工。原代理不可用或明确拒收时最多补建一次，补建失败由主会话接管。消息送达状态不明时先等待，避免两个代理同时改写。独立盲审仍交给只读 `research`。复用会话不保证缓存命中。
- **派工提示** 只应在内置助手启动或复用消息送达后显示。主会话负责核对改动和测试结果。规划、交接、复核都会产生开销，实际耗时和额度取决于任务。
- **本模型低思考**。选择 `same_low` 后，只使用当前模型对应的 Low 档，支持 Gemini Helium。High 和 Extra 可以降档，Medium 和 Low 仅在上下文 ≥120k 时隔离，Minimal 留在主会话。找不到匹配项或派工失败时，主会话继续执行并说明原因。默认档位仍为 `flash`。
- **可选写前计划冷审与交付盲审**：全套餐均可在侧栏或 CLI 按需开启（默认均关闭）：① **写码前计划冷审**在 ≥3 文件/高风险方案等待审批前或轻执行派发前，最多调度 1 轮官方内置只读 `research`（1× 原价）做零聊天历史盲审，排查隐含假设、遗漏需求与边界矛盾（单轮说「跳过计划审查」可豁免）；② **改码后独立盲审**在获批计划或轻执行 `self` 完工后，按批准计划条款 vs 实际 Diff 逐条核销（`已实现 / 遗漏 / 偏离原方案`），同时保留测试断言弱化审计、原始终端证据核验与 `Stop` 阶段真实调起核验（漏调 `research` 最多提醒补验 1 次）；③ 兼容 Plannotator 等外部工具导出的结构化批注/划选打回意见，准确判为「打回修订」防误触发轻执行或自动 Boost。宿主没提供 `research` 时，主 Agent 如实声明跳过、不阻断流程。
- **卡壳止损**：免费版或关 Boost 时，命令连挂 3 次或连改 2 轮仍红，立刻停下盲改，转交只读角色排查根因。会员开 Boost 后，遇到明确疑难任务、连挂 3 次或连改 3 轮仍红（给 Orchestrator 原生“失败 2 次回交 Neon”留出自愈空间），自动派 `DeepInvestigator` / `DeepCoder` 接力，主会话验收结果。

历史设计与调研归档：[多智能体路由调研](https://github.com/zou172866/Antigravity-agy-cmd/blob/v4.1.0/docs/research/multi-agent-routing-best-practices.md) · [免费档 v2.3 设计提案](https://github.com/zou172866/Antigravity-agy-cmd/blob/v4.1.0/docs/proposals/free-tier-v2.3.md)

### 5. 右侧面板与一键自更新

- **即点即生效**：重试次数、触发范围、测试门禁、防伪绿守卫、严格交付模式、更新下载源和账号档位，全在右侧「agy-cmd 自动路由」面板可视化开关。
- **一键查新与验签自更新**：点面板右上角「检查更新」即可实时查新并一键升级（支持国内镜像切换与失败自动回滚，详细步骤见上方 [怎么更新](#怎么更新)）；后台定期检查默认开启，可通过面板开关、`--auto-update-check off` 或 `AGY_CMD_DISABLE_AUTO_UPDATE_CHECK=1` 关闭；「自动静默更新」默认关闭，按需开启。
- **克制的 Star 提醒**：面板右上角可随时点 `★ Star` 关注更新。累计替你自动续跑救场满 3 次后轻提示一次，点过或关闭就永久收起。
- **聊天直调**：直接在对话里说“把自动重试改成 5 次”“开启 Boost 接入”或“列出 Antigravity 内置斜杠指令的区别”，AI 会直接改好或给出对照。

## 命令行管理

**原生包**　在插件根目录运行 `.\hooks\agy-cmd.exe --status`（Windows）或 `./hooks/agy-cmd --status`（macOS、Linux）。以下示例中的 `node skills/agy-cmd/scripts/setup-auto-router.mjs` 均可换成这个可执行文件。启动可选 MCP 时使用子命令 `mcp`。旧版 Node 与 Python 命令仍可转发。

```bash
# 极速只读查询当前套餐档位、Boost 开关与配置修订号（免目录扫盘）
node skills/agy-cmd/scripts/setup-auto-router.mjs --tier --json

# 查看插件状态与当前设置
node skills/agy-cmd/scripts/setup-auto-router.mjs --status

# 修改自动重试次数（off / 1..50 / infinite）与触发范围（smart / all_failures / goal_only）
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-retry off
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-retry 5 --retry-scope smart
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-retry infinite

# 切换免费版或会员版，并可选控制计划获批后自动 Boost / 卡壳换视角 / Plan Mode 兜底
node skills/agy-cmd/scripts/setup-auto-router.mjs --plan-tier free
node skills/agy-cmd/scripts/setup-auto-router.mjs --plan-tier paid --boost on
node skills/agy-cmd/scripts/setup-auto-router.mjs --boost-after-plan-approval on
node skills/agy-cmd/scripts/setup-auto-router.mjs --free-fallback on --plan-fallback on

# 清空累计自动重试统计（不改账号档位与 Boost）
node skills/agy-cmd/scripts/setup-auto-router.mjs --reset-stats

# 开关交付前强制测试门禁（默认关闭），可选配置自定义验证命令
node skills/agy-cmd/scripts/setup-auto-router.mjs --delivery-test-gate on
node skills/agy-cmd/scripts/setup-auto-router.mjs --delivery-test-cmd "npm run typecheck && npm test"
node skills/agy-cmd/scripts/setup-auto-router.mjs --delivery-test-gate off

# 开关防偷懒/防伪绿守卫（默认开启，0 额外额度）与严格交付模式（默认关闭，联动测试门禁 + 有界独立盲审）
node skills/agy-cmd/scripts/setup-auto-router.mjs --integrity-guard on
node skills/agy-cmd/scripts/setup-auto-router.mjs --strict-delivery on
node skills/agy-cmd/scripts/setup-auto-router.mjs --strict-delivery off

# 全套餐开启写码前计划冷审（默认关，审批或轻执行前最多 1 轮内置只读 1x research）
node skills/agy-cmd/scripts/setup-auto-router.mjs --pre-plan-review on

# 全套餐开启计划或轻执行完工后一次独立盲审（内置只读 1x research，含批准计划条款 vs Diff 防跑偏核销）
node skills/agy-cmd/scripts/setup-auto-router.mjs --free-plan-review on

# 强规划 · 轻执行三档（off / plan_approved / auto）与内置 self 档位（1x 原价：flash / flash_lite / same_low）
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor plan_approved --light-executor-model flash
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor auto --light-executor-model flash_lite
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor auto --light-executor-model same_low
node skills/agy-cmd/scripts/setup-auto-router.mjs --light-executor off

# 开关后台定期自动检查新版本（默认开启）
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-update-check off
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-update-check on

# 开关同主版本 + Ed25519/SHA-256 静默自动更新（默认关闭），并指定下载源（auto / official / cn）
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-update-install on
node skills/agy-cmd/scripts/setup-auto-router.mjs --auto-update-install off
node skills/agy-cmd/scripts/setup-auto-router.mjs --update-source auto

# 检查插件文件完整性与本机同步
node skills/agy-cmd/scripts/setup-auto-router.mjs --sync-check

# 停用插件
node skills/agy-cmd/scripts/setup-auto-router.mjs --remove
```

运行 Node.js 兼容测试和官方插件严格校验。开发者还可在源码仓库运行 `go test ./...`，完整步骤见[原生运行时验收](https://github.com/zou172866/Antigravity-agy-cmd/blob/v4.1.0/docs/go-runtime/verification.md)。

```bash
npm test
agy plugin validate --strict .
```

仅源码仓库维护校验（发行 ZIP 不含 `scripts/`）：

```bash
npm run version:check
npm run prefix:budget
npm run pack:release
```

---

## 近期更新

完整历史版本与安装包见 [GitHub Releases](https://github.com/zou172866/Antigravity-agy-cmd/releases)。

### v4.1.0

#### 本次更新了什么

- **新增「动工前先复述需求」开关（默认关闭）：** 开启后，AI 在修改代码前会先用几句话复述你的目标、改动范围和预期结果，确认无误再动工，减少理解偏差；不依赖任何外部工具，且你明确说“直接执行”时会直接放行。
- **新增「外部跨模型复核」开关（默认关闭）：** 开启后，可在多文件方案定稿前和改码收尾时调用外部模型做只读复核，所有代码编写与测试验证仍走 agy-cmd 原有流程，互不冲突。
- **多工具兼容与思考强度档位：** 复核通道支持「自动探测 / Codex / Claude / Orca」四选一（未安装时安全降级提醒）；思考强度提供「尽量最高思考（默认，按次自动探测最高档、不改写你本机配置）」「跟随默认」和「Codex 6.3 Ultra（显式指定，不支持时自动降级）」三档。
- **面板与命令行全链路同步：** 右侧面板、Node/Go 命令行、独立规则安装和可选 MCP 工具均已同步支持这些新开关。

#### 怎么更新

结束当前任务后，在面板点击「检查更新」和「立即更新」，再重启 Antigravity。v4 同大版本升级会保留你原有设置（新开关默认关闭，按需开启）。从 v3 升级请先备份设置和会话，并手动确认更新。通过插件管理器安装的用户请在管理器中更新。离线更新请从同一发布页下载对应平台的 ZIP 和 `SHA256SUMS.txt`，按安装说明校验。

#### English Summary

- Added two opt-in, default-off switches: Confirm Requirements Before Editing and External Cross-Model Review (read-only plan and diff review).
- Supports Auto / Codex / Claude / Orca read-only review routing and three reasoning-effort modes (max supported, CLI default, Codex 6.3 Ultra) without modifying user CLI config files.
- Keeps settings schema at v3 with full parity across Sidecar panel, Node/Go runtimes, CLI flags, and MCP schema.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

在设置 v3 中新增 `confirmRequirementsEnabled`、`externalReviewEnabled`、`externalReviewer`（`auto|codex|claude|orca`）与 `externalReviewEffort`（`max|default|codex_63_ultra`），完成 Node/Go 双端 SessionStart 逐字节对齐、34 项 CLI 参数一致性、Sidecar 面板展开配置与冲突提示、以及 MCP 参数目录同步。已在 Windows x64 通过 `npm test`、`go test ./...`、`scripts/native/verify-all.mjs`、`npm run prefix:budget`、`npm run version:check` 与 `agy plugin validate --strict` 验收。发布包包含通用 ZIP 及 Windows、macOS、Linux 的 x64 和 ARM64 原生包。

</details>

### v4.0.2

#### 本次更新了什么

- 分行引用“禁止调用子代理”和“允许调用子代理”请 AI 解释时，插件会保留原来的派工权限。
- 追问引文里“为什么禁止”或“如何允许”时，减少把提问当成修改权限的误判。
- 在分行示例后另起一行写“现在允许调用子代理”或“禁止调用子代理”，插件仍按这条指令处理。

#### 怎么更新

结束当前任务后，在面板点击「检查更新」和「立即更新」，再重启 Antigravity。正常更新会保留设置。从 v3 升级请先备份设置和会话，并手动确认更新。通过插件管理器安装的用户请在管理器中更新。离线更新请从同一发布页下载对应平台的 ZIP 和 `SHA256SUMS.txt`，按安装说明校验。

#### English Summary

- Quoting several delegation rules for explanation is less likely to change permissions.
- Explicit instructions on a new line after the list still apply. No extra model call is required.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

Go 版在本地识别连续引文、段落和提问，不增加模型调用。回归用例覆盖分行引用、引文后的提问和明确授权、禁用指令。验证环境为 Windows x64，发布包包含通用包及 Windows、macOS、Linux 的 x64 和 ARM64 版本。

</details>

### v4.0.1

#### 本次更新了什么

- **提问和授权更容易分清。** 在 Go 版里，询问怎么修、举例说明派工规则时，更少误触发修改或派工。
- **中途改口更及时。** 任务还在进行时，收紧重试次数、取消免测或禁止派工等要求能更早生效。旧任务的取消记录也更少干扰新任务。
- **测试结果核对更严格。** 区分实际跑过的测试、只列出用例和没找到测试的情况，减少把打印的结果当成测试通过的误判。
- **面板说清为什么停下。** 可以区分宿主限流、拒绝工具权限、等待用户回复和任务结束等情况。

#### 怎么更新

从 v3 跨主版本升级需要手动确认。先结束正在运行的任务，备份设置和会话，在面板点击「检查更新」和「立即更新」，再重启 Antigravity。正常更新会保留设置。通过插件管理器安装的用户请在管理器中更新。离线更新请从同一发布页下载对应平台的 ZIP 和 `SHA256SUMS.txt`，按安装说明校验。

#### English Summary

- The Go runtime distinguishes more repair questions and quoted examples from instructions to act.
- Retry limits and withdrawn permissions take effect while work is still running.
- Empty test runs and printed reports no longer count as passing tests in the covered cases.
- The panel explains more reasons why work stopped. Upgrading from v3 requires a manual update.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

Windows x64 的回归验证覆盖 Go 运行时、Node.js 兼容测试、冻结场景回放、常驻提示词预算和插件清单。提供通用包及 Windows、macOS、Linux 各自的 x64 和 ARM64 包。跨平台构建不代表已在全部系统上实机运行。

</details>

### v3.3.1

#### 本次更新了什么

- 明确**回复前白话提醒**的适用边界：要求模型在思考、排查、写码与验证阶段保持完整专业深度，仅在最终写给用户看的回复中改用通俗大白话讲清，避免前置提示拉低干活质量。
- 同步精简右侧面板该开关的说明文案，不改动已有配置键、钩子触发时机或额外额度消耗。

#### 怎么更新

v3 用户在右侧面板依次点击「检查更新」和「立即更新」，现有设置会保留。通过插件管理器安装的用户请在管理器中更新。离线安装请下载对应平台的 ZIP 和同一版本的 `SHA256SUMS.txt`。

#### English Summary

- Scoped the opt-in plain-language reminder strictly to final user-facing responses so internal reasoning, debugging, coding, and verification stay at full technical depth.
- Synced the side-panel description to match while preserving all existing settings and hook behavior.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

Windows x64 验证覆盖 21 个 Go 包、319 项 Node 测试、前缀预算校验（常驻规则前缀 0 B 增量）、严格插件清单校验与完整原生冻结回放。发布页提供通用包、Windows、macOS 和 Linux 的 x64 与 ARM64 平台包，以及校验和文件。

</details>

### v3.3.0

#### 本次更新了什么

- 右侧面板新增默认关闭的**回复前白话提醒**开关：开启后，每轮向模型发起新提问、模型开始回复前自动附加一句简短白话提醒，提示模型用通俗易懂的话讲清内容，下轮立即生效。
- 严格限定只在真实新用户提问时触发一次，若本轮已有其他路由提示会自动合并为单条消息；同轮工具回调、后台任务唤醒、自动续跑、纯压缩对话、点审批按钮、子智能体及静默模式均不误触，也不影响既有独立盲审。
- 独立脚本模式下修改其他参数会完整保留该开关设置；关闭时保持常驻前缀与稳态零额外开销。

#### 怎么更新

v3 用户在右侧面板依次点击「检查更新」和「立即更新」，现有设置会保留。通过插件管理器安装的用户请在管理器中更新。离线安装请下载对应平台的 ZIP 和同一版本的 `SHA256SUMS.txt`。

#### English Summary

- Added an opt-in side-panel toggle (**Plain-Language Reminder Before Reply**) that injects a concise plain-language reminder once per genuine new user turn.
- Skipped mid-turn callbacks, background wakeups, bare `/compact`, empty approval clicks, subagents, and silent mode while preserving standalone CLI fallback settings.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

Windows x64 验证覆盖 21 个 Go 包、319 项 Node 测试、30 项 CLI 参数与 153 次原生 CLI 对照调用、前缀预算校验（常驻规则前缀 0 B 增量）、严格插件清单校验与完整原生冻结回放。发布页提供通用包、Windows、macOS 和 Linux 的 x64 与 ARM64 平台包，以及校验和文件。

</details>

### v3.2.2

#### 本次更新了什么

- 精简右侧面板中**缺陷先复现**与**反过度设计**两条开关的说明文字，改为 1–2 行易懂大白话，窄边栏阅读更清爽；注入给 AI 的严谨规则正文与关闭时的提示均保持不变。

#### 怎么更新

v3 用户在右侧面板依次点击「检查更新」和「立即更新」，现有设置会保留。通过插件管理器安装的用户请在管理器中更新。离线安装请下载对应平台的 ZIP 和同一版本的 `SHA256SUMS.txt`。

#### English Summary

- Tightened the side-panel helper descriptions for both engineering discipline toggles into concise plain-language lines without changing the underlying rules or settings contract.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

Windows x64 验证覆盖 21 个 Go 包、318 项 Node 测试、前缀预算校验（常驻规则前缀 0 B 增量）、严格插件清单校验与完整原生冻结回放。发布页提供通用包、Windows、macOS 和 Linux 的 x64 与 ARM64 平台包，以及校验和文件。

</details>

### v3.2.1

#### 本次更新了什么

- 完善默认关闭的**缺陷先复现**开关文案：将运行时结论收紧为正反对称三态——仅就所测场景，不符预期判缺陷、符合预期判通过，仅凭只读推理或证据不足一律归为无法定论且待核不改。
- 明确纯静态事实直接以原文定位或静态检查为准，优先复用既有单测并只补覆盖缺口，保留必要回归而临时排查脚本用后即弃；高危且复现途径均受阻时凭逐行源码证据立项并标注静态确证待验收。
- 同步更新右侧面板该开关的说明提示；不新增额外开关或修改已有配置键、命令行参数与 MCP 契约。

#### 怎么更新

v3 用户在右侧面板依次点击「检查更新」和「立即更新」，现有设置会保留。通过插件管理器安装的用户请在管理器中更新。离线安装请下载对应平台的 ZIP 和同一版本的 `SHA256SUMS.txt`。

#### English Summary

- Tightened the opt-in **Reproduce Before Fixing** switch into a symmetric runtime evidence rule (fail confirms defect, pass confirms tested behavior, read-only or insufficient evidence stays inconclusive).
- Separated static facts from runtime tests, prioritized reusing unit tests while keeping ad-hoc probes disposable, and kept the existing two-switch public contract unchanged.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

Windows x64 验证覆盖 21 个 Go 包、318 项 Node 测试、前缀预算校验（常驻规则前缀 0 B 增量）、严格插件清单校验与完整原生冻结回放。发布页提供通用包、Windows、macOS 和 Linux 的 x64 与 ARM64 平台包，以及校验和文件。

</details>

### v3.2.0

#### 本次更新了什么

- 右侧面板、命令行与 MCP 新增两个默认关闭的跨工作区工程纪律开关：**缺陷先复现**（修复缺陷前先在授权范围内复现）与**反过度设计**（高危项做最小防护、低频低危不设特例、交付前全量审 diff），全套餐可用。
- 开启后仅在下次新建主会话启动时一次性合并注入，不改动常驻规则前缀，也不会在每轮对话重复注入；关闭开关不会撤回当前会话已注入的内容，将在下次新主会话生效。
- 修复独立脚本模式下修改其他参数时可能丢失已有「禁止自动调用子智能体」偏好的问题，并让原生版与通用版在首次引导抢占及锁等待时互不吞掉已开启的纪律规则。

#### 怎么更新

v3 用户在右侧面板依次点击「检查更新」和「立即更新」，现有设置会保留。通过插件管理器安装的用户请在管理器中更新。离线安装请下载对应平台的 ZIP 和同一版本的 `SHA256SUMS.txt`。

#### English Summary

- Added two opt-in engineering discipline toggles (**Reproduce Before Fixing** and **Anti-Over-Engineering**) that apply once per new main session across any workspace.
- Exposed both toggles consistently across the side panel, CLI flags, and optional MCP configuration tool without adding always-on prefix overhead.
- Preserved existing preferences during standalone CLI fallback writes and aligned atomic first-run onboarding claim behavior between Go and Node runtimes.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

Windows x64 验证覆盖 21 个 Go 包、318 项 Node 测试、30 项 CLI 参数与 153 次原生 CLI 对照调用、前缀预算校验（常驻规则前缀 0 B 增量）、严格插件清单校验与完整原生冻结回放。发布页提供通用包、Windows、macOS 和 Linux 的 x64 与 ARM64 平台包，以及校验和文件。

</details>

### v3.1.1

#### 本次更新了什么

- 更新耗时较长时，原生版会保留仍在运行的更新任务。多个操作同时触发检查时，也能各自完成策略判断。
- 安装前会检查更新包的目录、启动文件和事件脚本。包不完整时，保留当前安装。修复了 Windows 短路径导致的更新检查异常。
- 计划中用 `&&` 串联的检查可以分开执行。通过的部分会被记住，提醒只列出尚未通过的部分。
- 只改网址或行尾注释前的代码也能触发验证提醒。批量编辑会逐文件检查，子目录中的占位代码修复后会按原路径复核。
- 批量运行命令时会逐条检查是否改动测试文件。`npm test && echo ok && npm run build` 这样的正常进度输出可以通过检查。

#### 怎么更新

v3 用户在右侧面板依次点击「检查更新」和「立即更新」，现有设置会保留。通过插件管理器安装的用户请在管理器中更新。离线安装请下载对应平台的 ZIP 和同一版本的 `SHA256SUMS.txt`。

#### English Summary

- Keep active updates protected and reject incomplete packages before installation.
- Count successful checks separately in a verification chain, and catch code changes inside URL strings.
- Check each command in a batch for test changes while allowing progress messages in a successful command chain.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

Windows x64 验证覆盖 21 个 Go 包、315 项 Node 测试、147 次 CLI 直接调用对照和 7 组冻结回放。发布页提供通用包、Windows、macOS 和 Linux 的 x64 与 ARM64 平台包，以及校验和文件。

</details>

### v3.1.0

#### 本次更新了什么

- 右侧面板新增「禁止自动调用子智能体」，默认关闭。开启后，同模型助手、轻执行、Boost、卡壳排查和独立审查都需要你在本轮明确要求。团队协作和工作流也受这个开关限制。
- 说「请派一个子智能体检查测试」只授权一次。即使这次调用失败，主会话也不能自动再派一个。说「继续」或批准计划不会授权派工。
- 开关会保留原来的派工设置，关闭即可恢复。必跑测试仍然有效，需要独立审查的任务会保留待审状态。

#### 怎么更新

v3 用户在右侧面板依次点击「检查更新」和「立即更新」。更新后，在「账号档位与计划执行」中开启「禁止自动调用子智能体」。从 v2 切换到原生版，请先备份设置和会话，按[快速安装](#快速安装)操作并重启 Antigravity。通过插件管理器安装的用户请在管理器中更新。

#### English Summary

- Turn on the new opt-in switch to require an explicit request before delegating, including to a worker running the same model.
- A request for one subagent permits one attempt. A failure, plan approval or “continue” cannot authorize another attempt.
- Turning the switch off restores your previous routing preferences.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

原生版和通用版在派工前检查本轮授权，拦截嵌套派工、自动补派和向已有助手续派。Windows x64 并发测试中，明确授权一个子智能体后，同时发出的三次请求只放行了一次。发布页提供六个平台包、通用包和 SHA256SUMS.txt。

</details>

### v3.0.0

#### 本次更新了什么

- 五个生命周期 Hook 改由 Go 程序直接处理，缩短每次调用的启动等待。右侧面板沿用原有布局，后台没有新增常驻服务。
- 原生包支持 Windows、macOS 和 Linux 的 x64、ARM64。命令行、面板和按需启动的 MCP 共用同一程序，日常运行无需安装 Node.js。
- 会话禁委派和模型限制在锁争用、后台唤醒和旧回复迟到时仍生效。计划需要修订时继续等待确认。
- 测试失败、错目录通过和重复回执分别处理，降低误报通过与重复扣除重试次数的风险。

#### 怎么更新

从 v2 切换到 Go，请先结束运行中的任务，备份设置与会话，运行[快速安装](#快速安装)中的对应命令，再重启 Antigravity。设置沿用原目录。跨主版本不会静默升级。用 v2 面板手动更新会安装通用 Node.js 版。由 Marketplace 管理的安装请继续使用插件管理器。

#### English Summary

- One Go executable handles hooks, the existing side panel, CLI and optional MCP on Windows, macOS and Linux for x64 and ARM64.
- Preserve delegation restrictions, plan feedback and failed checks across contention and late callbacks.
- To migrate from v2, back up your sessions, run the matching installer in Quick Install and restart Antigravity. A manual v2 panel update stays on the portable Node.js channel.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

原生 ZIP 与通用 ZIP 在 `latest.json` 中分别签名，发布页提供 `SHA256SUMS.txt`。Windows x64 和 Linux x64（WSL）已运行跨进程、竞态和回滚测试。macOS 和 ARM64 进行了交叉构建及包检查，尚未实机运行。实际使用中遇到问题，请在 [Issues](https://github.com/zou172866/Antigravity-agy-cmd/issues) 附系统、版本、安装方式和脱敏复现步骤，勿上传私人会话。

[安装与回退](https://github.com/zou172866/Antigravity-agy-cmd/blob/v4.1.0/docs/go-runtime/rollout.md) · [功能对照](https://github.com/zou172866/Antigravity-agy-cmd/blob/v4.1.0/docs/go-runtime/matrix.md)

</details>

### v2.18.4

#### 本次更新了什么

- 将「禁止调用子智能体」下沉为工具调用前硬拦截：覆盖子智能体创建、发消息、团队协作、工作流及板面派工；禁令在本会话持续生效（包含压缩上下文与长对话轨迹滚窗），仅在用户明确允许解除后恢复。
- 收紧禁令识别与单轮例外：讨论或引用禁令示例不再误改会话授权；明确解除后自动恢复必要的独立盲审门槛；单轮句首 `/boost`、`/swarm` 等命令仅对当轮对应协作生效，不永久解除禁令，并保留安全收尾操作。
- 当右侧面板「强规划·轻执行」设为关闭时，硬拦截降档轻模型子智能体及对旧轻执行助手继续派工（含刚创建尚未回复及批量派工场景），同时保留已有执行事实与完工盲审，不误拦主会话同模型独立自查。
- 状态写入或会话锁异常不再把已判定的硬拒绝降级为放行，并保护被拦截的盲审记录，避免误判为服务不可用或审查通过。
- 右侧面板明确标注「关闭」仅停用轻执行派工，如需在当前会话彻底禁止所有子智能体可直接在对话中说明。

#### 怎么更新

已开启「自动静默更新」的 v2 用户可等待后台更新。其他用户请在右侧 agy-cmd 自动路由面板点击「检查更新」，再点「立即更新」。现有设置会保留。

#### English Summary

- Enforce "no subagents" as a session-sticky PreToolUse hard deny across subagent, messaging, swarm, workflow, and board dispatch tools, persisting across `/compact` and transcript tail rollover until explicitly lifted.
- Distinguish rule discussions from real bans, allow single-turn leading slash commands without lifting the ban, and restore independent review gates cleanly once the ban is lifted.
- Hard-block downgraded light-executor delegation and follow-up dispatches to existing light workers when "Strong Planning · Light Execution" is set to Off while preserving audit facts, blind review, and normal same-model checks, backed by 304 passing tests.

### v2.18.3

#### 本次更新了什么

- 测试前设置环境变量、激活虚拟环境等合法前置语句后测试通过，现可正常清除历史失败并展开复合脚本覆盖，不再触发自动续跑误循环；动态切目录、尾随语句或管道掩盖退出码仍严格拦截。
- 准确解析桌面端带前后提示文案的子智能体回执，修复批量派工部分失败误判已启动、多角色会话编号串台，以及自然语言批准计划后下轮助手续接丢失原任务范围的问题。
- 完善「禁止调用子智能体」边界：当轮生效即干净收口、跨轮持久化禁令，并忽略需求代码块内粘贴的规则文本，避免误拦截盲审。
- 补齐 Shell 与 PowerShell 脚本的 TODO 注释审计并消除字符串字面量误报，同时在自更新回滚双错进入恢复态时完整保留原始系统错误码与真实失败路径。
- 消除包管理器目录参数识别中的正则回溯风险，并加固跨平台命令行路径引号转义与摘要算法。

#### 怎么更新

已开启「自动静默更新」的 v2 用户可等待后台更新。其他用户请在右侧 agy-cmd 自动路由面板点击「检查更新」，再点「立即更新」。现有设置会保留。

#### English Summary

- Fix valid pre-verify setup clearing, wrapped desktop subagent receipt parsing, and natural-language plan approval handoff context.
- Tighten delegation-prohibited enforcement while ignoring fenced code blocks, and fix script comment auditing plus rollback double-fault diagnostics.
- Eliminate regex backtracking and harden CLI quoting/hashing with 299 passing tests.

### v2.18.2

#### 本次更新了什么

- 同一常量微改、强依赖或共享上下文任务，以及明确禁止派工、锁定当前模型或禁止模型降级的请求留在主会话，同时保留必要的独立盲审门槛。
- 测试前清理环境变量或临时目录、PowerShell 失败短路后打印结果，以及分号/管道包装的单个测试失败后干净单跑通过，不再被误判为伪绿或遗留失败。
- 失败计数、震荡检测与「已验证通过」状态按当前轮次隔离，旧轮遗留失败不再跨轮触发误拦；首次写测试跑红与修改文档/状态文件不再计入代码震荡。
- 零改动假完工核验放行纯 `/compact` 与口播稿等非改码文案任务，同时继续拦截真实改码或已批计划的零写入宣称完工。
- 排除书名号标题、调试面板/异常重试等普通表述以及否定或只读约束下的「无人值守」措辞，避免误触发调试升级或自动续跑。

#### 怎么更新

已开启「自动静默更新」的 v2 用户可等待后台更新。其他用户请在右侧 agy-cmd 自动路由面板点击「检查更新」，再点「立即更新」。现有设置会保留。

#### English Summary

- Tighten delegation and model-lock constraints while preserving independent blind review.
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

#### 本次更新了什么

- 同一任务继续修改或复验时，优先交给原来的 Flash 子代理，减少重复读取上下文。新任务仍单独派工，复用会话不保证缓存命中。
- 原代理不可用或明确拒收时，最多新建一个替代代理。新建失败由主会话接管。消息是否送达还不明确时先等待，避免两个代理同时修改文件。
- 「强规划 · 轻执行」新增「本模型低思考」选项。找不到同系列 Low 档时，主会话继续执行并说明原因。
- 要求「禁止跳过测试」或「报告跳过数」时，插件会继续检查测试结果。

#### 怎么更新

在右侧面板点击「检查更新」，再点「立即更新」。原设置会保留。已使用 Flash 的用户无需额外配置。

#### English Summary

- Follow-up edits and rechecks prefer the original Flash worker. Uncertain delivery waits to avoid duplicate work.
- If the worker is unavailable, the main session tries one replacement and takes over if that fails.
- The optional same-model Low setting and improved test-skip detection are included in this release.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

通过本轮派工与宿主回执关联子代理。回归测试覆盖自动派工、计划批准、桌面端多行消息、任务切换、拒收回退和独立盲审。消息送达后还须匹配原代理的回复，才能作为复用执行的完成证据。

</details>

### v2.17.1

#### 本次更新了什么

- “禁止使用空断言、跳过测试”等要求会保留测试检查，Stop 根据实际执行结果记录验收状态。
- 要求报告通过数、失败数和跳过数时，插件会继续检查删减断言或禁用用例等行为。用户明确要求跳过本轮测试时仍可豁免。

#### 怎么更新

版本发布后，在右侧面板点击「检查更新」和「立即更新」。原设置会保留。

#### English Summary

- Verification stays active when a prompt prohibits skipping tests.
- Reporting skipped counts keeps the test integrity guard active.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

用 Flash 和 same_low 两组原始请求进行隔离回放，覆盖当前输入与已保存的会话信号，并分别验证成功和失败回执。

</details>

### v2.17.0

#### 本次更新了什么

- 「强规划 · 轻执行」新增可选的 `same_low`，可将实现交给同系列的 Low 模型，支持 Gemini Helium。默认仍为 `flash`。
- 找不到对应 Low 档或派工被拒时，插件会提示主会话说明原因并继续执行。未成功启动的派工不会作为已执行的凭据。
- 修复“实现功能，但不要修改插件配置”被误判为全局禁止编辑的问题，保留只读和等待确认的要求。

#### 怎么更新

新版本发布后，在右侧面板点击「检查更新」并选择「立即更新」。原设置会保留。如需启用，请在「强规划 · 轻执行」中选择「本模型低思考」。

#### English Summary

- Opt into `same_low` to delegate to a matching Low model, including Gemini Helium.
- Scoped edit restrictions now preserve execution and verification. Failed launches no longer count as completed delegation.

<details>
<summary>技术细节与验证 / Technical Details & Verification</summary>

桌面端实测 Neon High 成功派工给 Neon Low，主会话复跑 21 项测试全部通过。模型不支持及派工被拒的分支通过隔离 Hook 回放验证。

</details>

### v2.16.6

- **修复 PowerShell 多项检查汇总命令被防伪绿误拦**：在 Windows PowerShell 中用 `Write-Output` 打印分段标题、逐条保存退出码并在末尾统一检查所有退出码（只要任意一项非零就 `exit 1`）的常见多步校验写法现已正常放行；而真正掩盖失败的裸 `; Write-Output`、漏检变量、误用 `-and`、重复覆写退出码以及用 `Write-Output (npm test)` / `echo (npm test)` 包裹测试等写法继续严格拦截。
- **多仓库根下跑单子包绝对路径测试，全量套件通过即可干净消账**：在多项目根目录直接用绝对路径跑某个子项目的定向测试后，现会自动归属到对应子项目，后续在该子项目跑通全量测试（例如 `npm --prefix` 方式）即可准确清账、不再被停机自动续跑拦回，也不会误锁其他子项目；跨多个子项目的测试仍严格隔离，且被前置钩子拒绝未执行的命令不再留下幽灵失败记录。
- **消除红灯期对刚新建/刚新增测试与中间纯加断言的反复弹窗**：调试本轮刚新建、尚未通过过的测试文件或刚新增的测试块，以及仅修改普通注释并在原有测试代码中间纯粹插入新断言时，不再弹出「修改已有测试文件」的红灯期确认弹窗；删减断言、加跳过标记或弱化通过条件的完整性保护依然 100% 生效，且新测试一旦跑绿一次即自动转入红灯保护基线。

### v2.16.5

- **高成本审查开关补齐模型档位与额度权衡提示**：右侧面板与 CLI 手册为「写码前计划冷审」「严格交付模式」「计划获批后自动用 Boost」补充清晰提示——适合中低档模型或高危改动，顶配旗舰模型高思考模式下会额外消耗约 20%–55% 额度，按需开启更省心。
- **卡壳自动派工减少主会话重复复查**：触发会员自动 Boost 或免费版自动换视角排查时，现明确要求主会话信任子代理带文件/行号证据的只读结论，仅核对关键改点而不再从头全量重查，避免二次烧额。
- **升级长程 `/goal` 与多解择优模板**：将 `/goal` 治理模板从写死的 9 步串行流程升级为「目标与范围 / 成本思考预算与硬停条件 / 确定性验收标准」三要素加硬边界，把中间拆解留给强模型自主规划；并新增 4 类「深度破局放大器」实战用法，配合测试与基准门禁激发架构级重构与性能优化。

### v2.16.4

- **测试完整性保护精准区分条件环境跳过与无条件跳过**：不再把 Python 的 `@pytest.mark.skipif(not HAS_FFMPEG, ...)`、`@unittest.skipUnless(...)`、`if ...: pytest.skip(...)`、`except (ImportError, ModuleNotFoundError, FileNotFoundError): pytest.skip(...)`，以及 JS `it.skipIf(!HAS_DOCKER)`、Go `if testing.Short() { t.Skip(...) }` 一刀切判成“偷懒跳过”，并按文件后缀隔离规则避免 Go 正则误伤 Python 的 `t.skip()`/`b.skip()`；真正的无条件跳过、嵌套取反恒真条件（如 `skipif(not (False))` / `skipIf(!!true)`）与宽泛 `except Exception: pytest.skip(...)` 吞错转跳继续严格拦截。
- **消除新建测试文件与未读盘覆写误报**：新建测试文件在具备有效断言的前提下，合法条件环境跳过与清理代码（`except OSError: pass`、`catch {}`、辅助函数 `return;`）直接放行，但出现无条件跳过、永真断言、死分支或**声明用例却全文件 0 有效断言**时仍强制确认；工作区外、超 512 KB 与 PostToolUse 下的 `Overwrite: true` 覆写不再用空基线把原有 skip 误算为新增。
- **弹窗文案直接展示命中符号并严守反夹带/红灯底线**：确认弹窗现区分「新建测试文件」与「弱化已有测试」并附具体命中标记（如 `（命中：@pytest.mark.skip ×3）`）；给已有测试套条件跳过、夹带偷改旧用例及红灯失败期内追加跳过测试仍保持强制拦截。

### v2.16.3

- **修复 Windows PowerShell `Push-Location` / `Pop-Location` 绿灯误判**：正确识别 `$code=$LASTEXITCODE; Pop-Location; exit $code`、`if ($LASTEXITCODE -ne 0) { Pop-Location; exit $code }` 与带显式退出码透传的 `try / finally` 惯用写法，复跑全绿后即可准确消账，不再出现全绿后仍被停机钩子拦回或过早报卡壳的情况；真正掩盖失败的裸 `Pop-Location`、无透传 `try / finally` 与 `exit 0` 继续严格拦截。
- **错目录漏切路径的调用报错不再永久卡账**：在父目录漏切路径导致直接找不到测试文件或清单（0 条用例执行）时，切到正确子目录跑通同一条测试或对应全量套件即可顺利消账；真实测试失败的跨仓库隔离边界保持零放宽。
- **尊重用户点拒绝权限后的暂停追问**：当你在权限确认弹窗点拒绝并追问原因时，助手解释完停下等你确认不再被停机自动续跑钩子强行打回；一旦恢复调用工具或开始新轮次即自动恢复守护。

### v2.16.2

- **大幅减少停机自动续跑与防伪绿误拦**：正确识别后台任务与超长截断输出里的通过回执，支持 Windows PowerShell 5.1 严格失败短路写法、多段切目录与只读探测管道；包含 `Test-Path` 的普通命令不再误触发防伪绿拦截，用 `npm run verify` 等复合脚本或 `run_checks` 复跑通过也能准确核销先前失败。
- **减少过早触发自动升级与换视角排查**：刚写完修复补丁还没跑测试不再被抢先打断，同一轮并行命令失败合并计数，编译报错修通后首次进入运行期断言不再误算震荡。
- **红灯期纯加断言不再一刀切弹窗**：测试失败期间纯新增回归断言或新用例（满足 6 条安全约束且零删改）可直接放行；确实需要拦截时会展示具体的行列与断言改动指纹，并按子仓库隔离、不跨仓误锁。

### v2.16.1

- **批量改超过 16 个文件时不再漏记核对清单**：用 `apply_edits` 一次改几十个文件时，交付审查现在会完整记录每一个真正写入的文件，不会只记前 16 个；如果中途只有部分文件写入成功，也只按实际写入的文件记账，避免误拦或漏检。

### v2.16.0

- **新增默认开启的「防偷懒 / 防伪绿守卫」（0 额外额度）**：自动拦截测试命令里的假绿灯写法（`|| true`、`; exit 0` 等）、试图改弱测试断言或动测试配置的行为、新写进代码的 `NotImplementedError` 假桩，以及一字未改就谎报修好的情况。
- **新增可选的「严格交付模式」**：在面板或命令行一键开启后，自动联动交付测试门禁，并在多文件/多需求改完后派内置只读 `research` 做有界独立盲审（钩子自动核验并注入真实需求、改动文件与测试结果，防跑偏；盲审后若再改码会自动要求复验，单轮说「跳过盲审」可豁免）。

<details>
<summary>技术细节</summary>

- 面板与 CLI 同步新增 `integrityGuardEnabled`（`--integrity-guard`）与 `strictDeliveryMode`（`--strict-delivery`）；加固分目录/分测试族/全量与子集校验账本隔离，支持 `/compact` 续跑保留任务上下文且不把用户原始提示明文落盘 `.state.json`。
- 同步加固独立 MCP stdio 服务的 `outputSchema` / `structuredContent` 契约，补齐 GitHub Actions CI、CodeQL 与跨平台路径兼容修复。

</details>

### v2.15.5

- **彻底修好 Windows 切换对话时偶发闪黑窗的问题（#3）**：在 Windows 下切标签或查会话信息时，后台不再弹出闪烁的命令行黑框，同时避免了偶发面板卡顿。
- **新增可选的独立 MCP 服务与容器支持**：方便外部 MCP 客户端或目录扫描接入（Antigravity 桌面端默认不挂载，依然保持 0 常驻前缀 Token 与 0 额外进程）。

---

## 黄金搭档：搭配 `agy-dart` 一起使用

`agy-cmd` 负责**自动选轨、测试门禁、防跳过审批与卡壳恢复**；同作者开源的高人气姊妹插件 [**`agy-dart`**](https://github.com/zou172866/Antigravity-agy-dart) 负责**合并零碎工具调用、过滤刷屏终端输出、优化 KV 缓存命中与揪出后台静默偷烧 5 小时额度**。两款插件同样零第三方依赖，推荐同时安装互补护航。

---

## 赞助与支持

### 企业品牌展位（Sponsors · 虚位以待）

`agy-cmd` 与 `agy-dart` 的用户高度集中于高频使用 **Google Antigravity、Claude Code、Codex** 的重度 AI 开发者与技术团队负责人。欢迎大模型 API 平台、算力厂商与开发者工具品牌按月投放品牌 Logo 与直达链接：

| 🥇 首席合作伙伴（虚位以待） | 🥈 金牌赞助位（虚位以待） | 🥈 金牌赞助位（虚位以待） |
| :---: | :---: | :---: |
| **[在此展示您的品牌 Logo 与官网](mailto:mr.prj@qq.com?subject=agy-cmd%20Sponsor)**<br/><sub>精准触达高频 AI 编程重度用户</sub> | **[虚位以待 · 点击洽谈](mailto:mr.prj@qq.com?subject=agy-cmd%20Sponsor)**<br/><sub>双插件 README 中英文同步曝光</sub> | **[虚位以待 · 点击洽谈](mailto:mr.prj@qq.com?subject=agy-cmd%20Sponsor)**<br/><sub>支持品牌曝光与联合实战测评</sub> |

> 品牌赞助洽谈：邮箱 [`mr.prj@qq.com`](mailto:mr.prj@qq.com) 或添加微信 `zhijianzhizou`（请备注 `Sponsor`）。

### 个人赞赏支持

本项目由独立开发者维护并持续跟进 Antigravity 新版兼容。倘若 `agy-cmd` 替你拦住了残次代码交差、省下了排错精力，欢迎请作者喝杯咖啡：

<details>
<summary><strong>☕ 点击展开微信赞赏收款码</strong></summary>
<br/>
<p align="left">
  <img src=".github/assets/wechat-tip.png" width="220" alt="微信赞赏收款码" />
</p>
<!-- 后续开通爱发电后可在此补充链接：也欢迎通过 [爱发电](https://afdian.com/a/你的主页) 支持持续更新 -->
</details>

---

## 社群交流与定制合作

- **开发者交流群（QQ 群 / 微信群）**：
  - **QQ 交流群**：**`1131633447`**（直接搜群号加入「AI 编程省流与 Agent 实战交流群」）；
  - **微信交流群**：添加作者微信 **`zhijianzhizou`**（请备注 `Antigravity` 或 `agy` 邀你入群），第一时间获取多智能体调度实战经验、额度优化技巧与版本动态。
- **企业工作流定制与技术顾问**：承接以下商业交付与咨询服务：
  1. **团队级 AI 编码护栏与自动路由落地**：针对 Google Antigravity / Claude Code / Codex 的任务分级门禁、交付测试守卫与配额成本治理；
  2. **私有 MCP Server & 高阶 Skills 定制开发**：连接企业内部业务系统、防幻觉知识工程及自动化生产管线定制；
  3. **企业内训与一对一技术顾问**：协助研发或内容团队搭建高确定性的 AI Agent 生产闭环。
  - **商务联系**：邮箱 [`mr.prj@qq.com`](mailto:mr.prj@qq.com) ｜ 微信 **`zhijianzhizou`**（请备注 `商务合作`）。
