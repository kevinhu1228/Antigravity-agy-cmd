# v3.0.0 验证记录

## 差分结果

固定基线为 `v2.18.4^{commit}` 即 `ddbe384e6375f02a12e586a4775db5b0f11c63b9`。原始测试清单见[索引](tests.csv)，对应范围见[矩阵](matrix.md)。两端使用合成输入和隔离状态，不能把函数调用次数当成独立用例数。

- Linux x64（WSL）核心回放 125,040 次，124,927 次相同，113 次差异，未分类 0。审计回放 38,436 次相同。另有替换模式，原断言直接检查 Go 返回值。Windows 五事件入口替换 2,209 次，Hook 组 212 项通过。
- [差异审查](../../scripts/native/reviewed-changes.mjs)逐项检查输入、回执及变化字段。命令身份截断 55、命令展示 3、否定轻量模型 18、继承限制 9、待合并策略身份 8、待合并模型限制 2、压缩恢复 12、无索引回执配对 2、审查提醒上限 1、保留有作用域的失败 1、无关权限拒绝 2。`--exact` 会报差异。正常模式要求类别、次数、其余字段和回放完整性都符合预期。
- v3.0.0 是首个 3.x 稳定版本。同主版本自动更新用目标版本的 `-rc.1` 作前序输入，保留原成功断言。另测从 2.18.4 静默升级必须返回 `majorUpgrade`。原版升级、离线替换、故意中断、恢复、回退和再次升级分别检查。
- Windows x64、Linux x64（WSL）运行 Go 测试、vet、race、实际 CLI 与安装回退。Windows App SDK 对照 92 项，另测独立面板与 MCP。真实桌面 UI 操作、macOS 和 ARM64 运行仍需实机反馈。交叉构建和包审计覆盖 6 个目标。
- 13 个 Go 模糊测试目标各运行过 60 秒。故障注入覆盖写入失败、部分提交、回退失败与重新恢复。日志模型探索 21,523 个不同状态，交付模型 6,687 个，十种故意注入的缺陷全部被检测。TLC 检查有界状态迁移，不能证明生产实现或任意历史完全正确。

## 审计修补后的复验

Windows x64 上先用 `ff1fb0d` 的 Go 实现对照冻结语料，随后按编辑审计、计划和证据两批复跑。审计回放 38,436 次，其中 9 次新增 Stub 文件绝对路径。核心回放 125,040 次，其中 124,785 次相同，255 次差异包含原有 113 次、9 次绝对路径和 133 次 Windows 计划路径归一化。绝对路径由原始编辑和工作目录推导，归一化保留显示目录与完整回执。审计和核心的严格探针分别为 18 和 14 次，替换模式分别为 32,065 和 13,590 次。上述次数按调用统计。

验收脚本通过 Git 取出 `ddbe384` 的原始测试与 JS 参考实现，先校验冻结摘要，再依次执行预算、客户端、Hook、审计、核心、核心替换和审计替换。候选 Go 代码与嵌入资源在独立目录构建。纯函数共用测试进程，带状态的 Hook 仍单独启动。常规 `go test` 中跳过的 `internal/replay.TestReplay` 由这一流程驱动。分类仅用于对照差异，原断言、严格探针和替换模式独立判定。

共享文件锁继续兼容 JS。Go 端不会按年龄回收活 PID 的事务。JS `hooks/lib/fs-atomic.mjs` 非严格模式的超时行为仍需跨端协调。PID 复用和进程间互斥的剩余风险留待内核锁迁移时处理。

## 复验命令

在临时工作副本运行，保留基线标签和升级测试用到的历史标签。使用独立的 HOME、USERPROFILE、APPDATA、临时目录、配置、状态与插件槽位。不要指向实际用户目录。网络接口测试仅使用回环随机端口。准备 Node 24、Go 1.24 或以上、Git、tar、Python 3.11 或以上与本机安装器。将 Go 加入 PATH 或设置 GOROOT。race 另需支持的平台和 C 编译器。开发测试工具不会随插件安装。

```sh
npm test
npm run prefix:budget
npm run version:check
agy plugin validate --strict --json .
node scripts/native/verify-all.mjs
# 独立的 Linux CI 作业
CGO_ENABLED=1 go test -race -count=1 ./...
```

- 统一脚本设置独立临时主目录与 Go 缓存，并关闭 CGO。它依次运行 `go vet ./...`、无缓存的 Go 测试、六组原生测试、当前 CLI 双轨对照及冻结回放。失败时按日志给出的临时路径检查证据。单独复跑冻结对照用 `node scripts/native/frozen-replay.mjs`，各组输出目录含 `tests.log`、`summary.json` 和 `calls.jsonl`。
- 用 `go test -list '^Fuzz' ./...` 列出目标。每次指定一个包和一个完整函数名，执行 `go test -run '^$' -fuzz '^FuzzName$' -fuzztime 60s ./internal/PACKAGE`。
- 使用受信任的 Sidecar SDK，设置 `AGY_CMD_TEST_SIDECAR_SDK` 为其绝对入口，再运行 `node --test scripts/native/sidecar.test.mjs`。模拟响应与真实账户操作须区分。
- 准备 [TLC 1.8.0](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0) 和 Java 后运行 `node scripts/native/model-check.mjs /abs/tla2tools.jar /abs/java`。脚本核对工具摘要和模型覆盖。模型见 [Journal](models/Journal.tla) 和 [Delivery](models/Delivery.tla)。
- 令 `AGY_CMD_TEST_RELEASE_MANIFEST` 指向签名完整的本地清单，再运行 `go test -count=1 -run '^TestLocalReleaseSignatures$' ./internal/update`。本机 Go 客户端校验通用包及匹配当前平台的条目。发布流水线还需校验其余条目和实际下载内容。

## 性能复现与边界

原版读写量、CPU、工作集与分位数见[基线表](design.md)。在临时目录构建，`BIN` 指向本机程序，`OUT` 指向尚不存在的绝对目录，`ZIP` 指向其中匹配当前平台的包。Windows 的可执行文件加 `.exe`。

```sh
CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="-s -w" -o "$BIN" ./cmd/agy-cmd
node scripts/native/bundle.mjs --out-dir "$OUT"
python -I scripts/native/bench.py "$BIN" --rounds 200
python -I scripts/native/bench.py "$BIN" --shell "$ZIP" --rounds 20
```

第一种调用直接拉起进程，支持另跑 `--startup`、`--idle`、Linux GNU time 的 `--rss`。第二种经临时安装后的真实 shell 命令启动，按相同输入和事件顺序运行。二者测量范围不同。保存每轮样本，预热与正式轮次分开，不删除离群点。比较性能时要先检查输出、退出和状态。

|Windows x64 实际安装命令|v2.18.4 中位 ms|v3.0.0 候选中位 ms|
|---|---:|---:|
|SessionStart|66.30|23.49|
|PreInvocation|124.65|26.03|
|PreToolUse|90.88|23.52|
|PostToolUse|100.09|27.65|
|Stop|92.35|24.91|

Windows 10 x64、Node 24.22.2、5 次预热后每场景 20 对。仅确认本机方向，不用小样本推断尾延迟、进程树资源、系统冷盘或其他平台的降幅。该平台程序约 10.38 MiB，安装会增加一份可执行文件。当前 Go 运行代码约 2.7 万行，测试约 1.2 万行。按函数分支估算复杂度中位 5、P95 为 22，仍有 15 个函数超过 30。维护重点是命令识别、轮次与授权判断，以及两条分发路径的兼容性。
