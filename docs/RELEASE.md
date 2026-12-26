# agy-cmd 发版与兼容性防踩坑指南

本文档仅供本仓库维护者发版自查，不随插件运行时规则注入用户对话。

## v3 平台包与兼容通道

从 v3.0.0 开始，正式发布需要工作区统一流水线。先做[原生验收](go-runtime/verification.md)。在工作区根目录运行 `node scripts/release-pipeline.mjs ship agy-cmd --notes <file> --dry-run`，发布时经授权使用 `--execute`。演练与正式发布都保留严格预检。

1. `pack:release` 继续生成旧客户端可读的通用 ZIP。`scripts/native/bundle.mjs` 在相同白名单上为 Windows、macOS 和 Linux 各生成 amd64 和 arm64 两个包。原生包只能额外包含对应目标的可执行文件。运行安装器后才会绑定五个 Hook 和面板。
2. 七个原名 ZIP 共用一份 `SHA256SUMS.txt`。`latest.json` 根级保留原版签名记录，`platforms[goos-arch]` 各自包含完整的版本、资产、摘要和签名。逐个校验。不能用只生成根记录的旧式单包签名命令覆盖聚合清单。
3. 对照标签、线上清单、全部发布资产和本地构建摘要。使用临时配置和真实下载包检查安装、管理命令、Hook、面板以及回退。跨主版本必须手动更新。详见[兼容通道与回退](go-runtime/rollout.md)。

---

## 1. 修改 `agents/cmd-verifier.md` frontmatter 必须分两版发布（硬规则）

### 为什么不能单版直接改？
已安装旧版 `agy-cmd` 的用户在侧栏点击「在线自更新」时，执行校验的是**本地旧版** `sidecars/panel/version-update.mjs` 中的 `isValidVerifierRole()`（`validate-archive` 阶段）。
如果新版压缩包直接给 `agents/cmd-verifier.md` 新增或变更了旧版校验器不认识的 frontmatter 字段（例如 `commandExecutionPolicy` 或额外只读工具），旧版自更新器会立即把新包判为 `incomplete` 并拒绝升级（`v2.6.0 → v2.7.0` 离线自更新验证已实测暴露该问题）。

### 标准两版升级步骤
1. **第 N 版（先放宽校验器，不动角色文件）**：
   - 同步放宽 [sidecars/panel/version-update.mjs](../sidecars/panel/version-update.mjs) 的 `isValidVerifierRole` 与 [skills/agy-cmd/scripts/setup_auto_router.py](../skills/agy-cmd/scripts/setup_auto_router.py) 的 `validate_verifier`（仅放宽经确认安全的只读工具白名单或无害元数据字段，严禁放行写/shell/MCP 权限）。
   - 保持 `agents/cmd-verifier.md` frontmatter 不变，补充新旧版本离线自更新回归测试后发布第 N 版。
2. **第 N+1 版（确认存量升级后再改角色字段）**：
   - 待存量用户基本升至第 N 版及以上，再修改 `agents/cmd-verifier.md` 的 frontmatter，并在离线自更新测试中验证 `N → N+1` 顺利通过。

### `agents/cmd-verifier.md` 下线与删除进度（Antigravity #1890 · 4× 自定义 Agent 计费）
因 Antigravity `1.5.17+` 对自定义/插件 Agent 计约 4× 配额，独立复核与卡壳换视角已迁回官方内置只读 `research`（1× 原价）。为避免 `<= 2.8.1` 存量用户在侧栏在线自更新时因旧版 `REQUIRED_FILES` 缺文件触发 `UpdateError("incomplete")`，`agents/cmd-verifier.md` 保留了超过 2 个过渡版本后正式移除：
1. **v2.8.2（第 N 版）**：钩子、Skill 与文档全部改派内置 `research` / `self`；新版 `version-update.mjs` 与 `setup_auto_router.py` 已放宽为 `agents/cmd-verifier.md` 可选存在（存在时仍严检只读安全不变量）；`agents/cmd-verifier.md` 保留兼容 `v2.8.1` 的 frontmatter，仅把 `description` 改为 YAML 安全 `DEPRECATED` 文案（不含 `: ` 与 ` #`）。
2. **v2.8.3～v2.14.7（过渡缓冲期）**：保留 `agents/cmd-verifier.md` 占位文件，为跳版升级的存量用户留出充分缓冲。
3. **v2.14.8（已完成删除）**：已删除 `agents/cmd-verifier.md` 与空 `agents/` 目录，并从 `sidecars/panel/bundle-manifest.json` 与安装 CLI 打包目录清单中移除（保留 `isValidVerifierRole` / `validateVerifier` 可选校验，旧安装升级时自动清除残留文件）；发版说明附**跳版直升兜底提示**：「`<= 2.8.1` 用户若跨版在线更新提示 `incomplete`，请改用一键安装脚本或 `node skills/agy-cmd/scripts/setup-auto-router.mjs --install`（兼容入口 `python skills/agy-cmd/scripts/setup_auto_router.py --install` 仍可用）升级」。

---

## 2. 其他发版兼容性红线

- **保留 `hooks/bootstrap.mjs` 双轨跨工作区引导器（防 ESET 崩溃回归）**：`hooks.json` 的核心解析、安全隔离与 `.update-in-progress` 协同逻辑统一收敛在零插件依赖的 `hooks/bootstrap.mjs` 中；安装（`setup-auto-router.mjs --install`，含 `setup_auto_router.py` 转发兼容壳）与在线自更新（`version-update.mjs`）必须落盘短路径文件启动命令（模式 A，零 `node -e`、零正则），仓库/发布 ZIP 保留无正则精简跨工作区加载器（模式 B，避免旧版 IDE 在外部业务仓库 `cwd` 下找不到插件脚本）。不得回退为 4 KB 级内联正则 polyglot `node -e` 命令，避免 Windows 下触发 ESET `ekrn.exe` / `em048_64.dll` 栈溢出崩溃（Issue #2）。
- **保留 `skills/agy-cmd/scripts/setup_auto_router.py` 薄转发壳（兼容 `v2.14.x` 在线自更新）**：`v2.14.13` 及更早在线更新器的 `REQUIRED_FILES` 校验仍要求该路径存在且非空，因此在过渡版本内保留 ~1.3 KB 纯转发脚本并禁用字节码生成（`sys.dont_write_bytecode = True`），新装与日常运行均不再依赖 Python 运行时。
- **不将 Sidecar 面板迁移为 MCP Apps**：保持独立 `sidecars/panel` 架构，确保设置页与钩子低延迟互通。
- **版本号多处同步与静态清单签名**：正式切版时运行 `npm run version:sync` 同步 `package.json`、`plugin.json`（含 `description`）、`sidecars/panel/index.html`（`.ver-pill`）、`skills/agy-cmd/SKILL.md` 标题版本，以及远程首装固定标签引用（`install.ps1`、`install.sh`、`README.md`、`README.zh-CN.md`），并通过 `npm run version:check` 校验一致；发布 `.zip` 后使用 `scripts/sign-manifest.mjs` 更新并签署 `latest.json`（Ed25519 签名 + `assetSha256` 校验）。
- **单机同步与零漂移**：源码改动后若需在本机立即生效并消除同步漂移，先运行（不再依赖 Python）：
  ```bash
  node skills/agy-cmd/scripts/setup-auto-router.mjs --install
  ```

---

## 3. 发版前标准验收命令

在 `e:/work/agy-cmd` 根目录执行，全部通过且无告警方可打 Tag / 发 Release：

```bash
npm test && npm run version:check && npm run prefix:budget && npm run pack:release && node skills/agy-cmd/scripts/setup-auto-router.mjs --sync-check --json && agy plugin validate --strict --json .
```
