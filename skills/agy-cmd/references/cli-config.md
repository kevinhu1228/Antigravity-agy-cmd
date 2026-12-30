# agy-cmd 纯 Node CLI 调参、门禁与自检手册

App（含 SSH 转发）可直接在 **[agy-cmd 自动路由](sidecar://agy-cmd/panel/)** 调节；IDE/CLI、无头远控或口令调参使用纯 Node CLI [scripts/setup-auto-router.mjs](../scripts/setup-auto-router.mjs)（其他目录运行时传绝对路径，如 `~/.gemini/config/plugins/agy-cmd/skills/agy-cmd/scripts/setup-auto-router.mjs`；旧 `setup_auto_router.py` 转发壳仍保留兼容）。

## 一、常用策略与门禁命令

```bash
# 自动重试（off / 1..50 / infinite）与范围（smart 默认 / all_failures / goal_only）
node scripts/setup-auto-router.mjs --auto-retry 5 --retry-scope smart

# 套餐、Boost、降级保护与统计清零（on/off；默认 free）
# 注：--boost-after-plan-approval 默认关；适合中低档模型或高危改动，顶配旗舰模型高思考模式下会额外消耗约 20%–55% 额度，按需开启
node scripts/setup-auto-router.mjs --plan-tier free
node scripts/setup-auto-router.mjs --plan-tier paid --boost on --boost-after-plan-approval off
node scripts/setup-auto-router.mjs --free-fallback on --plan-fallback on --reset-stats

# 交付测试门禁（默认关；"" 清空自定义命令回退自动探测；单轮「这次跳过测试」豁免）
node scripts/setup-auto-router.mjs --delivery-test-gate on --delivery-test-cmd "npm run typecheck && npm test"

# 防偷懒硬护栏（默认开，0 额外额度：拦伪绿/弱化断言/红灯改测/可执行空壳）与严格交付模式（默认关：联动测试门禁 + 首次盲审 1 次、最多复审 2 次）
# 注：--strict-delivery 适合中低档模型或高危改动；顶配旗舰模型高思考模式下会额外消耗约 20%–55% 额度，按需开启
node scripts/setup-auto-router.mjs --integrity-guard on --strict-delivery off

# 工程纪律双开关（默认关；仅在下次新主会话 SessionStart 单条注入，不改常驻前缀）
node scripts/setup-auto-router.mjs --repro-before-fix on --anti-bloat-guard on

# 动工前先复述需求 & 外部跨模型复核（默认关；复核方 auto/codex/claude/orca，强度 max 默认 / default 跟随设置 / codex_63_ultra 指定 Codex 6.3 Ultra；只读复核不接管施工，下次新主会话生效）
node scripts/setup-auto-router.mjs --confirm-requirements on --external-review on --external-reviewer auto --external-review-effort max

# 写前计划冷审 / 完工独立盲审（默认关；各 <=1 轮内置只读 1x research，强制全局查引用方；盲审 Stop 核验）
# 注：--pre-plan-review 适合中低档模型或高危改动；顶配旗舰模型高思考模式下会额外消耗约 20%–55% 额度，按需开启
node scripts/setup-auto-router.mjs --pre-plan-review on --free-plan-review on

# 强规划·轻执行（off / plan_approved / auto）与档位（内置 self 1x：flash / flash_lite / same_low；6 维门控 + OWNS/DONE_WHEN + 2 次熔断）
node scripts/setup-auto-router.mjs --light-executor auto --light-executor-model flash
# 同模型低思考（含 Gemini Helium）。无匹配 Low 时由主会话完成并说明原因
node scripts/setup-auto-router.mjs --light-executor auto --light-executor-model same_low

# 自更新与下载源（auto / official / cn；静态清单强制 Ed25519 + SHA-256 校验）
node scripts/setup-auto-router.mjs --auto-update-check on --auto-update-install off --update-source auto
```

## 二、生命周期、隔离安装与帮助参数

```bash
# 查档 / 状态 / 安装 / 零漂移校验 / 停用（支持附加 --json 输出机器可读 JSON）
node scripts/setup-auto-router.mjs --tier --json
node scripts/setup-auto-router.mjs --status
node scripts/setup-auto-router.mjs --install
node scripts/setup-auto-router.mjs --sync-check
node scripts/setup-auto-router.mjs --remove

# 独立 Skill 模式（无 hooks/sidecar）与自定义配置/状态目录（常用于隔离自检或测试）
node scripts/setup-auto-router.mjs --install --standalone --config-dir <DIR> --state-dir <DIR> --json
node scripts/setup-auto-router.mjs --sync-check --standalone --config-dir <DIR> --state-dir <DIR> --json

# 查看完整参数说明
node scripts/setup-auto-router.mjs -h
node scripts/setup-auto-router.mjs --help
```

> **参数约束**：`--install`、`--remove`、`--status`、`--tier`、`--sync-check` 五项生命周期动作互斥；`--json` 可与生命周期及写参命令组合；`--config-dir` / `--state-dir` 仅覆盖当次运行目录，不影响全局默认路径。
>
> **状态隐私迁移**：`sessions/*.state.json` 仅保存请求哈希与步骤定位引用，不落盘原始用户正文；升级前遗留的旧状态文件在 `readState()` 时立即于内存脱敏并补齐哈希，磁盘明文在下一次 `writeState()` 写入时自动清盘。
