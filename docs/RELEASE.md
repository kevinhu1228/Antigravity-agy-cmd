# agy-cmd v5 发版自查指南

本文档仅供仓库维护者发版自查，不随插件打入发行包。

## 5.x 正式包和旧面板兼容包

1. **单一通用包**：`v5` 为纯 Node.js 20+ 单源，仅发行单个通用 ZIP `agy-cmd-node-v<VER>.zip` 与 `SHA256SUMS.txt`（通过 `node scripts/pack-release.mjs --out-dir <dir>` 生成，仅收录 `bundle-manifest.json` 明确列出的运行文件，不含 `test/`、`scripts/`、`docs/` 或 Go/Python 产物）。
2. **保留新旧更新入口**。从 v5.0.4 起，面板读取 `updates/v5/latest.json`。v5.0.0 至 v5.0.3 仍读取根目录的 `latest.json`。工作区发布脚本对同一个 Node ZIP 签名一次，把相同清单写入两个地址并一起提交。发布后核对两个地址的直连和镜像内容。
   - v4.1.0 仍通过 GitHub Latest 获取兼容包。发布时保留通用版和六个平台的兼容 ZIP，使用独立的 `SHA256SUMS-bridge.txt`。检查 [兼容工作流](../.github/workflows/v4-bridge.yml) 成功后，再用旧面板核对升级。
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
