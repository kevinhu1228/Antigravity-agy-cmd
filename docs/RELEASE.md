# agy-cmd v5 发版自查指南

本文档仅供仓库维护者发版自查，不随插件打入发行包。

## 单包发布（`v5.0.0+`）

1. **单一通用包**：`v5` 为纯 Node.js 20+ 单源，仅发行单个通用 ZIP `agy-cmd-node-v<VER>.zip` 与 `SHA256SUMS.txt`（通过 `node scripts/pack-release.mjs --out-dir <dir>` 生成，仅收录 `bundle-manifest.json` 明确列出的运行文件，不含 `test/`、`scripts/`、`docs/` 或 Go/Python 产物）。
2. **签名静态清单**：正式发版前需同步适配工作区统一发布流水线（`e:\work\scripts\release-lib\repos.mjs`），并使用仓外 Ed25519 私钥运行 `node scripts/sign-manifest.mjs --sign` 生成并校验 `latest.json`（手动与自动更新均强制验签）。
3. **单钩子与版本同步**：
   - `hooks.json` 仅注册 1 个 `SessionStart` 处理器（仓库内保留模式 B 跨工作区引导器，安装/自更新时渲染为模式 A 指向 `hooks/bootstrap.mjs`）。
   - 切版后运行 `npm run version:sync` 并通过 `npm run version:check` 校验 8 处版本号与单包文件名一致。

## 发版前必检命令（隔离临时目录）

```powershell
npm test
npm run prefix:budget
npm run version:check
node scripts/pack-release.mjs --out-dir <tmp>
agy plugin validate --strict --json .
```
