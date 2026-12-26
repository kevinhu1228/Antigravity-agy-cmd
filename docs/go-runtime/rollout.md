# 安装、升级与回退

## 选择安装方式

- 从 v2 迁移请先完成任务并退出 Antigravity，保留插件和状态的独立副本，再用[一行安装命令](../../README.zh-CN.md#快速安装)选择当前平台。Windows、macOS 和 Linux 分别对应 windows、darwin、linux，x64 和 ARM64 对应 amd64、arm64。重启后生效。
- v2 只会通过面板手动更新到通用包。通用包、原始检出目录和未绑定的旧入口需要 Node.js 20 或以上。Marketplace 安装继续通过宿主管理器维护，Git 安装由 Git 管理。
- 离线安装从[同一版本发布页](https://github.com/zou172866/Antigravity-agy-cmd/releases/tag/v3.0.0)下载平台 ZIP 和 `SHA256SUMS.txt`。用同一标签的安装脚本，保留 ZIP 原名。macOS 与 Linux 需要 unzip。首次安装依赖可信发布源与 SHA-256，内置自更新还校验 Ed25519 签名。
- 自动更新默认关闭。启用后仅允许同主版本的已签名稳定包，失败版本会停止自动重试。不要在同一目录叠放多种安装方式。

```powershell
.\install.ps1 --archive .\agy-cmd-v3.0.0-windows-amd64.zip --checksums .\SHA256SUMS.txt
```

```sh
sh ./install.sh --archive ./agy-cmd-v3.0.0-darwin-arm64.zip --checksums ./SHA256SUMS.txt
```

## 核实安装

在已安装插件根目录运行 `.\hooks\agy-cmd.exe --status` 和 `.\hooks\agy-cmd.exe --sync-check`。macOS 与 Linux 用 `./hooks/agy-cmd`。核对插件版本、配置和状态位置。五个 Hook 和面板启动命令应指向同一个本地程序。查看原侧栏并在临时项目测试一次普通请求、禁委派、失败测试与修复后的明确通过。只有显式启用 MCP 才需要另启 `mcp` 子命令。

## 备份与中断恢复

默认插件目录是 `~/.gemini/config/plugins/agy-cmd`，状态是 `~/.gemini/antigravity/plugin_data/agy-cmd`。如果有自定义环境、`--config-dir`、`--state-dir` 或宿主分配目录，以实际位置为准。复制完整目录，包括设置、会话、事件、尚未合并的记录和本地规则。将备份放在插件扫描目录之外。不要更改其他插件。

1. 出现更新失败时先停用相关进程。检查面板恢复提示，保留当前目录、相邻更新工作目录和事务日志。不要手动删锁、标记、待合并记录或日志。
2. 日志有效时按提示在同一目标运行安装恢复。若原生程序已缺失，使用新解压的同平台完整包运行安装脚本，保留原路径和自定义目录参数。
3. 若事务已损坏，先备份现场，在空的临时位置验证旧版与副本。需要回滚时，将插件目录整体移出扫描目录并恢复已核验的原版备份，避免遗留原生入口。没有备份时可从 [v2.18.4](https://github.com/zou172866/Antigravity-agy-cmd/releases/tag/v2.18.4) 获取旧版，并准备 Node.js。
4. 不直接将活跃的 Go 会话交给旧版。可在 v3 源码目录对**离线状态副本**运行 `node scripts/native/rollback-check.mjs /absolute/path/to/state-copy`。遇到未合并失败、锁、日志缺口、检查点、模型限制或超出旧窗口时，保留当前副本，先在原版本完成或人工核对任务。检查通过也需复核限制与失败记录。使用升级前快照恢复时，另存之后的工作并重新核实，不能把旧快照当作最近进度。
5. 重新启动后复核设置、禁委派和最近测试结论。复现问题请提交[反馈](https://github.com/zou172866/Antigravity-agy-cmd/issues)，提供系统、架构、版本、安装方式和脱敏步骤。请勿上传真实会话、密钥或完整用户目录。
