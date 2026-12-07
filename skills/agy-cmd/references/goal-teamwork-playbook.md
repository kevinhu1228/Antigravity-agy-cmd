# Goal 长程治理、Teamwork 与单项委派模板

规划长程 `/goal` 治理闭环、跨天 `/teamwork` 迁移、单项 Subagent / `/boost` 委派或 `@` 上下文挂载连招时读取本卡。拆并行与 Swarm 模板见 [swarm-playbook.md](swarm-playbook.md)，批量 Workflow 模板见 [workflow-playbook.md](workflow-playbook.md)，完整指令速查见 [desktop-commands-matrix.md](desktop-commands-matrix.md)。

> **模板使用说明**：把示例中的路径、复现命令和指标换成当前项目真实值。生成付费或并发命令前先过技能准入判断；用户主动查看用法时直接展示适用条件与示例。

---

## 一、`@` 上下文挂载高频连招

- **锁死修改范围防乱改**：
  ```text
  /plan 升级 @目标目录/ 下的组件支持新功能，先出修改方案
  ```
- **直接喂终端报错修到全绿**：
  ```text
  /goal 根据 @终端 里的最新报错修复构建问题，直到编译与测试全部通过
  ```
- **跨会话继承上次结论**：
  ```text
  /plan 参考 @历史会话 里敲定的数据结构，完成剩余接口实现
  ```

---

## 二、Subagents 与 Boost 单项模板

**Subagents · 单项只读调查**

```text
请派一个可用的只读 research 子智能体，追踪 @src/cache/ 中缓存失效通知从哪里发出、哪些调用方接收。回报文件、行号和触发条件；主会话核对调用点并汇总。
```

**Boost · 单个可复现的疑难故障（付费）**

```text
/boost @src/queue/ 在两个消费者同时取消时偶发重复投递。复现命令是 go test -race ./queue -run TestConcurrentCancel -count=50。找出竞态，保留既有断言，修复后重跑同一命令并回报结果。
```

---

## 三、Goal · 长程治理闭环（全套餐，单会话）

适合降架构熵、统一重复实现、解耦模块这类跨多轮推进的目标。四个要点：锁定单仓库范围、每轮必须闭环、待确认不阻塞、写死硬性停止条件。

```text
/goal 在 <仓库路径> 的独立 worktree（分支 <name>）中降低架构熵。
范围：只改 <目录>；禁区：<公共 API / 数据格式 / 外部合同>。
每轮闭环：扫描 → 选复杂度最低的方案 → 补行为基线测试 → 迁移全部调用方 → 删除旧实现 → 跑 <验证命令> → 加防回归检查（lint / AST / 契约测试）→ 独立 commit → 更新 PROGRESS.md、ADR/、TASKS.md。
遇产品决策、破坏性迁移或改外部合同：禁擅自落地，记入 TASKS.md「待确认」，跳过并继续其他独立任务（仅主路径受阻、无剩余独立任务或处于只读 Plan Mode 时停下确认）。
停止：<N> 轮 / <时长> / 连续 2 轮无可安全落地项 / 验证连败 3 次。
验收：<可机器检查的指标，如无循环依赖、新增 lint 规则通过、测试全绿>。
```

- **范围红线**：多项目工作区根目录禁止直接跑，先锁定单仓库或单目录。
- **额度护栏**：自动重试设为 `infinite` 时必须写硬停止条件，防止空转烧额度。
- **回滚点**：每批独立 commit，代替 CLI 专属的 `/undo`、`/rewind`；出问题直接 `git revert` 该批。
- **付费 App 分流**：首轮按多个维度做全库扫描属于同质只读，可交 [Workflow 1（Diamond）](workflow-playbook.md) 或 [Swarm 3（只读评审团）](swarm-playbook.md) 并行出清单；落地写入多为紧耦合改动，按负向否决门回主会话串行执行，每批 commit 后可派内置只读 `research`（1× 原价）独立复核。
- **免费 / IDE**：全程单会话顺序推进，每轮自审 Diff 并实跑验证命令。
- **官方收尾信号**：原生 `/goal` 以 `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->` 为收尾信号，普通汇报或文档示例切勿误输出裸注释。

---

## 四、Teamwork · 多个里程碑分别验收（付费）

```text
/teamwork 将 @services/ 的订单接口迁移到新框架。先在范围访谈中确定迁移包清单、兼容性契约和验收指标。逐包验证契约测试全过，随后在同一数据集上比较 P95 延迟（增幅不超过 5%），验收交付附复现清单（候选分支/路径、基线 commit、复现命令、关键参数、实测指标与容差）。本次允许复用框架，采用 development 完整性模式；提交目标与验收产物供我审批后再实施。
```

Teamwork 范围访谈按允许范围选完整性模式：日常工程用 `development`，可复现演示用 `demo`，限定标准库从零评测用 `benchmark`。[完整性模式](https://antigravity.google/docs/teamwork#integrity-modes)
