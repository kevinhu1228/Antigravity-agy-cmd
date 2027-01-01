# 外部协作、复核与纯 Git 开发工作树细则

Orca 具体命令（`worker-start`、`send`、`reply`、`worker-read`、`check --wait`）委托本机 `orchestration` / `orca-cli` 技能，本卡只定边界与兜底。

## 一、外部协作与复核（A / B / C 三档）

- **A 档 · 只读初审**：方案初稿与高风险评审；严格只读，仅报带相对路径、1-based 行号与因果链的实证风险。
- **B 档 · 隔离复现与终审**：修前复现、改后终审；同步完整待测改动（含暂存/未暂存/未跟踪/删除/重命名/二进制）到独立临时副本（排除 `.git`）或隔离 worktree（可附临时分支，禁在主工作区切分支）实跑测试；测完确认进程退出后，仅安全清理本次 B 档临时目录与附带临时分支，不动开发树。
- **C 档 · Orca 隔离协作写码/排查**：**仅在用户确认含外部协作方案后启用**（不因旧配置自动授权）；经 Orca 优先调 `codex` 在隔离 worktree 按独占范围协作，以开发树为基线且只回收本任务增量，主会话审 Diff 并走 B 档复核，成果保留至确认合并后再清。
- **跳过**：纯问答/只读、禁派工/外审、子智能体 / Swarm / Orca Worker（禁递归）。

## 二、4 通道（兼容旧 `claude`）与思考深度

- **`codex`（推荐）**：直连本机 CLI（最省上下文）：A 档 `codex exec -s read-only --ephemeral -`（stdin）；B 档 `codex exec -C <隔离目录> -s workspace-write --ephemeral -`（无 `.git` 加 `--skip-git-repo-check`；Win `-o` 避软链接/junction）。
- **`auto`**：优先本机异构 CLI（Codex/Claude），未装再找运行中 Orca（Linux 非 Orca 终端用 `orca-ide`）；均不可用如实退回。
- **`orca`**：`orca agent installed --json` 选异构搭档（装有 `codex` 默认优先）；独立桌面端用 `orca orchestration check --wait` 等回执；无法确认隔离边界则退回只读。
- **`custom`**：纯文本偏好写提示词，禁拼 shell 命令；仅按确认范围授权。
- **兼容 `claude`**：A 档只读工具集；B 档须确认写权限锁死隔离目录（Win 无法确认则退回只读）。
- **思考深度（非 `custom`）**：`max` 选主力最高非 `persistent` 档（Orca 查 `orca agent models`；Codex 读 `$CODEX_HOME/models_cache.json` 或回退 `xhigh → high → 默认`）；`default` 跟随默认；`codex_63_ultra` 仅命中 Codex 时传 `gpt-6.3-astra` + `ultra`（CLI `-m ... --effort ultra`；Orca `--agent codex --model ... --effort ultra`），否则如实回退默认。

## 三、开发自动建工作树（纯 Git，零依赖）

- 正式改代码前生效；纯问答、只读、子任务、非 Git 目录跳过；已在隔离树不套娃。
- 建树前记基线 commit、目标主分支与已有脏改动（无关改动不混入；依赖已有改动须核清来源仅同步必要增量），用 `git worktree add -b <临时分支> <仓外独立目录>` 开发跑测，不动主工作区。
- 验收后先汇报改动、测试证据与分支路径；**经用户确认并核对目标主分支与工作区状态后**再合并（冲突或边界不清即停交用户，禁 `--force`），确认合并无遗留后再安全移除工作树与临时分支。

## 四、协同顺序、原话透传与硬红线

- **按已开启开关依次执行**：`需求确认 → 缺陷修前复现 → A 初审/审批 → 主会话建开发树 → 按范围分配唯一写手（显式传目录，轻执行仅派未分配范围，禁与 C 重叠）→ 集成后 B 终审 → 用户确认合并`。
- **开启前两条时，原话逐字写入外部模型说明并要求严格遵循**：
  - `发现的bug必须在隔离环境中测试实证，有证据再报告。`
  - `优先复用现有测试，不给低频低危场景堆特例；新增分支和用例要有明确依据，否则删并；交付前逐块复核全量改动并说明删减点。`
- **硬红线**：① 外部执行者与 B/C 档严禁碰主工作区源码/Git 状态与 `~/.gemini/config/`（配置实测须重定向临时目录；主会话仅在用户确认后合并）；② 正文走 stdin / `--body-file` / `--spec-file`，禁拼 shell 参数；③ 未授权禁 `git push`、建 PR 或改外部仓；④ 外部工具超时/报错绝不混报为业务测试失败。
