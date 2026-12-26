# 从 v2.18.4 到 v3.0.0

## 1. 决策与边界

从 [v2.18.4](https://github.com/zou172866/Antigravity-agy-cmd/tree/ddbe384e6375f02a12e586a4775db5b0f11c63b9) 建独立开发分支，基线主分支 102b7ee 仅多一次签名清单更新。采用 Go 标准库、按需子命令、原位兼容的数据格式和单独的平台资产。优先缩短频繁拉起的五个 Hook。保留原始 UI、常驻规则、技能与参考卡、公开调用方式、通用分发和可独立使用的旧版入口。对照[完整矩阵](matrix.md)审查行为，不按 JavaScript 文件边界移植。

旧版探针发现两个会影响日常反馈的风险。已有的 Go 命令包装可能只提供编码后的命令。失败后追加大量只读记录也可能把未解决的失败推出旧窗口。分别用命令身份证据和跨窗口验证状态处理，保留原始输入以供复核。禁止从包装、建议或缺失记录推定授权、成功或用户确认。

## 2. 现有架构如何工作

```text
plugin.json
  ├─ rules/AGENTS.md + skills/agy-cmd/SKILL.md + 六张按需参考卡
  ├─ hooks.json  agy-cmd-router
  │    └─ A 固定路径 / B 内联定位 → bootstrap → 事件入口
  │         ├─ 宿主/身份/工具归一 → 转录适配 → 事实与事件
  │         └─ 路由、计划、验证、审查、Stop → 一条 JSON
  ├─ sidecars/panel/sidecar.json → server.mjs 恢复入口
  │    └─ server-runtime → SidecarApp 或本地 HTTP → 原页面 / API / agentapi
  └─ CLI setup-auto-router.mjs ← Python 历史转发入口
        ↕ 设置、诊断、会话状态、事件与锁 ↕ 面板和 Hook 共用
外置 mcp/server.mjs → 复用配置、面板状态与命令校验，Glama 独立容器
发布工具 → 白名单 ZIP、校验和、签名清单 → 安装器或面板更新事务
```

**职责边界**　调度分为模型看见的常驻规则、按需技能与运行时裁决。仓库没有一个自行创建所有智能体的常驻调度器。指令建议与执行准入分别存在，PreToolUse 只对匹配工具实施硬约束。重构中不可将每个自然语言建议改成拦截，也不可把禁止派工降为提示。命令 Hook 走 stdin/stdout，面板属于全局插件的 App 场景，详见[宿主插件文档](https://antigravity.google/docs/build-plugins/)和[Sidecar 文档](https://antigravity.google/docs/sidecars/)。仍按仓库已有异 cwd 测试防护。

|入口|必须保留的输出及副作用|应当省掉的开销|
|---|---|---|
|SessionStart|主会话首次引导、App/IDE/CLI 差异，后续 {}|不读无关转录，不初始化路由、更新器|
|PreInvocation|同步轮次、限制、水位和压缩，正常 {}，触发时单个嵌套 injectSteps|显式 worker 快退，按需读取并复用尾部，未变不写|
|PreToolUse|退出计划、委派、轻工、命令、测试改动、research 改写。allow/deny/force_ask|无关工具先返回，写失败仍保留否决|
|PostToolUse|始终 {}，真实写入/命令回执、后台状态追加|只读 MCP、dryRun 跳过，能用内联回执就不重读步骤|
|Stop|安全刹车、自动重试、补证、分层结论与统计。allow 或 continue|先判定哪些上下文必需，绝不因早退漏记停止原因|

**代码集中点**　Hooks 共 19 个 .mjs、22,535 物理行。detector.mjs 4,936 行，其中 evaluatePreInvocation 约 2,094 行。另有 integrity-guard 2,988、plan-verification 2,157、transcript 2,118。CLI 1,635 行，面板 server.mjs 501 行、version-update 1,586 行。CLI、面板自举和 updater 为半更新可启动而重复了锁、恢复或校验逻辑。测试 6 文件约 3.43 万行，既有黑盒也有直接 import、源码和 SHA 约束。新方案缩短决策路径并共享实现，保留独立恢复能力。

### 原版成本与优先级

重构前在 Windows 10 x64、Node 24.22.2、Python 3.11.9 上跑了 22 组共 4,400 次。每组预热 5 次，固定种子 2184，分 200 轮交错启动新进程。计时包含读写管道与退出，保留系统页缓存。A 使用绝对路径，B 使用原 hooks.json 内联入口。下表摘自 A 和冷启动对照，不含 shell、模型与宿主排队。Windows 进程读写量含管道，不能推算实际磁盘传输。完整调用另见[复现步骤](verification.md)。

|固定入口场景|P50 / P95 / P99 毫秒|进程 CPU 均值 ms|峰值工作集中位 MiB|进程读 / 写 B 中位|
|---|---:|---:|---:|---:|
|Node 空进程对照|34.91 / 51.85 / 64.02|26.02|43.13|0 / 0|
|SessionStart 已配置|52.25 / 76.47 / 102.98|46.95|47.86|147482 / 3|
|PreInvocation 普通|95.59 / 125.31 / 144.09|95.00|52.84|920011 / 1882|
|PreInvocation 显式 worker|63.29 / 88.92 / 98.22|62.42|50.27|919884 / 3|
|PreToolUse 只读命令|69.25 / 94.60 / 103.99|64.61|50.60|919106 / 81|
|PostToolUse 失败回执|76.11 / 107.27 / 120.70|74.77|50.81|648856 / 405|
|Stop 空账本|69.73 / 99.91 / 111.14|66.48|50.58|919655 / 2016|
|Stop 明确重试|76.70 / 104.89 / 138.92|73.44|51.22|920156 / 3630|

1. **最高优先级是新进程和模块加载**。原版一次 Hook 已只有一个 Node 进程。PreInvocation、PreToolUse、Stop 在入口处理前静态加载 detector 的传递依赖。仅显式 worker 就出现 918,574 B 模块读取。Go 直接执行有机会消除这部分文件访问和 V8 初始化。宿主拉起进程的固定成本仍在。
2. **其次是决策计算、转录和证据合并**。重复调用写量很低但时延仍高。长转录增加约 320 KiB 读，已有限制。逐阶段 profile 后再判断哪些表达式、解析和锁值得优化。无依据缩短转录、删日志、减少检查或独立后台常驻都不选。
3. **最后优化低频管理路径**。独立面板无前端时 60 秒未观察到进程 CPU 和 I/O 增量，仍有约 51–53 MiB 工作集。保持隐藏退避、按需加载和宿主存活检测。先验真实可见/隐藏/自动更新差异，避免 UI 重写消耗主要工期。

## 3. 参考项目的可复核结论

研究对象为 Oranpeel0330 的提交与 [next/go-v2 固定快照 1cb426b](https://github.com/zou172866/Antigravity-agy-dart/tree/1cb426b74c8dc8a3084b989426d472a18e12f09c)。以下为代码和作者自报数据的区分。

|来源|源码或验证方法|对 agy-cmd 的决策|
|---|---|---|
|[PR #20](https://github.com/zou172866/Antigravity-agy-dart/pull/20) 031ae3e → 17bd717|[按角色分发](https://github.com/zou172866/Antigravity-agy-dart/blob/1cb426b74c8dc8a3084b989426d472a18e12f09c/cmd/agy-dart/main.go#L45-L115)，[Gate/Fast/Slow 与单次输出](https://github.com/zou172866/Antigravity-agy-dart/blob/1cb426b74c8dc8a3084b989426d472a18e12f09c/internal/hooks/runner.go#L95-L205)，[按需编译表达式](https://github.com/zou172866/Antigravity-agy-dart/blob/1cb426b74c8dc8a3084b989426d472a18e12f09c/internal/lazyre/lazyre.go#L8-L23)，[依赖图测试](https://github.com/zou172866/Antigravity-agy-dart/blob/1cb426b74c8dc8a3084b989426d472a18e12f09c/internal/archtest/arch_test.go#L81)|采用直接子命令、先做安全快退、单次回应、包依赖检查。保留 cmd 的 JSON/JSONL。无需 SQLite/WASM、FTS、索引、六层通用框架、额外 MCP 或固定 4 MiB 截断。|
|[PR #50](https://github.com/zou172866/Antigravity-agy-dart/pull/50) 7171d27 → 9fdecb0|[后端契约生成](https://github.com/zou172866/Antigravity-agy-dart/blob/9fdecb04d30195089d4c7338bb4313ccdbb7e7de/cmd/gen-ui-types/main.go)、[前端静态审计](https://github.com/zou172866/Antigravity-agy-dart/blob/9fdecb04d30195089d4c7338bb4313ccdbb7e7de/internal/archtest/web_audit_test.go)、会话缓存隔离与新鲜度验证|对比两端 API 响应，保留旧 JS 页面。有多个类型消费者再考虑生成声明。保留现有 HTML 和 nonce CSP，不引 Preact、Bun、Vite 或另一条 UI 发布链。|
|[PR #51](https://github.com/zou172866/Antigravity-agy-dart/pull/51) ca3d5fa → 1cb426b|Windows 原生功能并至同一程序。[CopyActionController](https://github.com/zou172866/Antigravity-agy-dart/blob/1cb426b74c8dc8a3084b989426d472a18e12f09c/internal/islandwin/copy.go#L101-L116) 和[结果有效性](https://github.com/zou172866/Antigravity-agy-dart/blob/1cb426b74c8dc8a3084b989426d472a18e12f09c/internal/islandwin/copy.go#L260-L340)区分当前目标代次和操作序号|已有面板 mutationSeq 与实例 ID 继续使用。回放 A→B→A、来源切换、旧响应晚到、未确认会话。只隔离确有差异的 Windows 文件和进程操作。无须新增原生悬浮窗。|
|[Batch 4，贡献者分支 dcf1606](https://github.com/Oranpeel0330/Antigravity-agy-dart/tree/dcf1606f2be85fd112399335860a64968075bd12)|[合并分支](https://github.com/zou172866/Antigravity-agy-dart/blob/1cb426b74c8dc8a3084b989426d472a18e12f09c/internal/hooks/runner.go#L188-L205)在事务回调内输出，[候选分支](https://github.com/Oranpeel0330/Antigravity-agy-dart/blob/dcf1606f2be85fd112399335860a64968075bd12/internal/hooks/runner.go#L212-L230)改成更新成功后输出。[验证标识样例](https://github.com/Oranpeel0330/Antigravity-agy-dart/blob/dcf1606f2be85fd112399335860a64968075bd12/internal/checkid/checkid_test.go#L34-L104)和[迟到回执](https://github.com/Oranpeel0330/Antigravity-agy-dart/blob/dcf1606f2be85fd112399335860a64968075bd12/internal/transcript/v1_22_6_check_status_parity_test.go#L141-L327)分别验证作用域与顺序|采用提交前重验、提交后回应和乱序测试，另测提交后断管。PreToolUse 已算否决是例外。固定语料的两端回放和差异分类见验收记录。|

Batch 4 与上游快照的共同祖先是 ca3d5fa，审阅时各自有独立提交，不能算作已经合入的功能。上游 [go.mod](https://github.com/zou172866/Antigravity-agy-dart/blob/1cb426b74c8dc8a3084b989426d472a18e12f09c/go.mod) 一个直接依赖，fork [go.mod](https://github.com/Oranpeel0330/Antigravity-agy-dart/blob/dcf1606f2be85fd112399335860a64968075bd12/go.mod) 五个。后者 [CI](https://github.com/Oranpeel0330/Antigravity-agy-dart/blob/dcf1606f2be85fd112399335860a64968075bd12/.github/workflows/ci.yml#L48-L107)另编 Windows C 快速入口，默认[安装器](https://github.com/Oranpeel0330/Antigravity-agy-dart/blob/dcf1606f2be85fd112399335860a64968075bd12/internal/installer/target_agy.go#L64-L124)仍指向主程序。这里不引入 C 前置程序、重复判定或另一套发布产物。

**性能口径**　#20 作者的 Windows 七轮交错对比是早期 Go 与 Node 的比较，Stop 中位 47.83 → 28.26 ms，PreToolUse 的低开销路径为 55.99 → 29.18 ms。Linux 的 82.5% 是 Go 优化前后多个场景耗时求和，其中大日志过滤 1,867.46 → 64.89 ms，占总节省约 66%。该项目的索引、检索、日志过滤不属于 cmd 的主要工作，不能套用这个比例。Windows 公布的 19.30 MiB 二进制同样不能外推。详见 [#20 性能表](https://github.com/zou172866/Antigravity-agy-dart/pull/20)。

**具体共存差异**　[Go PreToolUse](https://github.com/zou172866/Antigravity-agy-dart/blob/1cb426b74c8dc8a3084b989426d472a18e12f09c/internal/hooks/pre_tool_use.go#L191-L213)和[参数生成](https://github.com/zou172866/Antigravity-agy-dart/blob/1cb426b74c8dc8a3084b989426d472a18e12f09c/internal/clifilter/clifilter.go#L44-L90)表明原命令相同时可以只提供 --b64。cmd 的 detector-facts.mjs:695 先判断 cli-filter.mjs。应分别接受已知 JS 与二进制命令形态，优先原命令，其次实际编码，保留外层命令、执行目录和回执的独立证据。包装解析只用来归因，不能据它授予权限或判绿。未识别结构保持原始证据。

## 4. 三种方案的选择

|判断维度|保留 Node 并调整加载|Go Hook + Node 面板与管理|完整 Go 运行时 + 旧入口兼容壳|
|---|---|---|---|
|启动与进程|可让 worker 更早跳过，普通入口仍承担 Node 启动|五 Hook 直达 Go，预期涵盖多数启动收益|Hook 同混合版，管理面也可减少 Node 加载|
|常驻|现有按需 Hook，App 面板常驻|进程数相同，面板工作集仍为 Node|面板和显式 MCP 分别启动，无新增服务。工作集单独测量|
|分发|已有通用小 ZIP、Node ≥20|平台资产加旧 Node 文件，短期负担最高|平台包更大，正常运行可免 Node。旧 JS 调用仍需 Node|
|兼容与回退|低风险，解决不了全部启动成本|可按入口切换，跨语言配置与锁最容易漂移|风险集中在 SDK、更新、Windows 占用、旧版与跨平台|
|维护|保留巨型决策函数及多份恢复逻辑|需要两套工具链与跨语言合同，适合作为阶段落点|核心规则、配置和事务可单源，持续承担平台构建与旧入口回归|
|选择条件|Go 原型收益不足，或破坏正确性|五 Hook 已达标，面板或发行验证尚未通过|安装器选择平台包，保留通用包。未实测平台单列风险|


## 5. 实现和数据流

|目录|职责与边界|
|---|---|
|[cmd/agy-cmd](../../cmd/agy-cmd) 及根包|按可执行文件位置定位安装目录，分派 hook、panel、mcp、installer 与管理 CLI。根包提供内嵌资源。|
|internal/protocol、textutil、fsx|输入、规范化、兼容文本处理、原子写和平台文件操作。只在确有平台差异处拆分系统实现。|
|internal/settings、store、transcript|读写原有设置与分会话状态、锁、事件日志、待合并记录与转录。已写入与尚未合并的失败都属于有效证据。|
|internal/command、intent、evidence、verification、audit|区分命令显示、执行上下文、选择器、回执配对、测试状态与防伪绿判定。目录和任务身份参与匹配。|
|internal/delegation、policy、hook|分离用户约束、模型与子任务权限、路由、计划、验证和 Stop。Hook 负责读取输入、组织事务并回复。已确定的禁止操作在写入失败时仍须拒绝。|
|internal/admin、panel、mcp|兼容管理选项、面板 HTTP 与宿主协议、按需 MCP。面板和 CLI 共用配置与更新逻辑。|
|internal/update|校验发布渠道、签名、摘要、ZIP 与目标，完成替换、失败恢复和旧文件清理。安装事务与会话事件分开。|
|internal/replay、scripts/native、docs/go-runtime/models|仅用于开发期回放、构建、故障测试与模型检查，运行时不会启动回放服务。|

不增加后台转发、数据库、独立 UI 构建链或常驻遥测。常规操作保持一次 Hook 一个进程。平台包附带旧文件，供用户、旧版安装器和兼容入口使用。并存期间要同时维护 Node 行为基线和 Go 实现，新增行为必须说明两条分发路径有无差异。按目标平台和签名清单增加的发布成本是明确取舍。

## 6. 迁移顺序与验收条件

|批次|独立验收条件|未满足时的动作|
|---|---|---|
|R0 冻结旧版|核对标签、原始包、签名、输入、前缀和 304 项断言|不动旧安装|
|R1 构建与回放|最小进程、异目录、含空格路径、测试完整性和退出码|保留原入口，先纠正测量|
|R2 状态与 SessionStart|旧版设置、锁、子会话、共享读写和意外终止可恢复|隔离测试副本|
|R3 事件与 PostToolUse|命令身份、迟到回执、后台状态、部分写、重复和错目录都可解释|禁止丢弃原始证据|
|R4 PreToolUse|允许、询问、拒绝和改写分别回归，写失败不放行禁令|停止切换|
|R5 PreInvocation 与 Stop|路由、Plan、重试、失败保留、前缀和五事件全链路回放|五个事件作为一个版本单元回退|
|R6 CLI 与 MCP|管理脚本、旧版转发、退出码和工具响应使用同一份配置|维持兼容入口|
|R7 面板|原页面、App SDK、HTTP、更新与会话切换按接口和交互场景复核|对宿主未验证项明确标注范围|
|R8 发布与恢复|平台构建、包审计、验签、跨版本阻断、同主版本更新、失败回滚与旧版往返|按[回退流程](rollout.md)隔离损坏安装，保留现场|

以上是验收计划。[验证记录](verification.md)注明实测范围。交叉编译无法验证真实宿主和系统策略。

### 字节预算与复杂度

|预算项目|原版实测 B|硬上限 B|
|---|---:|---:|
|常驻 rules / skill frontmatter|1778 / 206|1800 / 240|
|按需 SKILL / 多智能体索引卡|7201 / 672|7400 / 900|
|最大参考卡（Swarm）|12547|12600|
|已测单条 / compact 未知裸命令|1491 / 622|1500 / 750|
|已测组合 / research overwrite|2065 / 3198|2150 / 3200|
|便携 hooks.json|12491|严格小于 12800|

目标是同等场景不增长，不能把剩余预算当扩写许可。对中英混排、emoji、长路径、并发提示组合测试最终 UTF-8 输出，既保留关键用户限制、失败与回查指针，又不添加常驻注释或 MCP 前缀。预算不足优先移除重复措辞和可选提醒，不截断授权和错误结论。
